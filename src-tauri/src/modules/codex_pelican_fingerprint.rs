//! 账号测智的「模型指纹」检测，评分算法来自 Dubias（crate `lmfpd`，MIT）。
//!
//! 原理：让模型凭第一反应写约 300 个 1–355 的整数，不同模型的选数偏好相对稳定，
//! 拿这些偏好和参考库比对，就能给候选模型排序。
//!
//! 输入：本批次的题目（[`Challenge`]）和模型逐轮的回复。
//! 输出：[`Report`]，包含候选排名、置信度（仅 3 轮都有效时）以及所选模型排在第几。
//!
//! 关键约束：
//! - 只用 SDK 的出题和离线评分。请求仍走测智自己的账号/供应商通道，凭据不会交给 SDK。
//! - 参考数据首次使用时由 SDK 联网下载（压缩后约 7.5 MB），之后读系统缓存目录。
//! - 排名只在参考库范围内有意义，不能证明模型身份，界面文案必须保留这一提示。

use crate::modules::codex_local_access::PelicanChatOutput;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::{OnceCell, Semaphore};

/// 一次评分最多接受 3 条回复，这是 SDK 的上限；也只有凑满 3 条有效回复才有置信度。
const MAX_ROUNDS: usize = 3;
/// 界面只展示前几名，避免把 80 多个候选全部传给前端。
const MAX_CANDIDATES: usize = 5;
/// 多轮回复拼成一份「原始回复」时的分隔。必须含空行：题目之间的数字不能粘连成一个数。
pub(super) const ROUND_SEPARATOR: &str = "\n\n---\n\n";

/// 参考数据解码后较大，进程内只加载一次。
/// 用 `OnceCell` 而不是 `LazyLock`：下载失败时保持未初始化，用户点重试即可重新下载。
static DETECTOR: OnceCell<Arc<lmfpd::Detector>> = OnceCell::const_new();
/// 评分是纯 CPU 计算；一批最多 200 个账号，限制并发以免占满阻塞线程池。
static SCORING_SLOTS: Semaphore = Semaphore::const_new(2);

/// 一轮题目。随批次一起存档，重试和历史记录重新评分都要用同一道题。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Challenge {
    pub prompt: String,
    /// 题目要求写多少个整数；评分时据此判断回复是否有效，不能丢。
    pub expected_count: u64,
}

/// 评分结论的类型，和 SDK 的 `Decision` 一一对应。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Verdict {
    /// 3 轮全部有效，有排名也有置信度。
    Scored,
    /// 有效回复不足 3 条，只有排名。
    Partial,
    /// 没有任何一轮写够有效数字。
    Unscorable,
    /// 数字序列不像语言模型写的（例如调用了程序生成、排过序）。
    NotModel,
}

/// 一个候选模型。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub name: String,
    pub family: String,
    /// 参考库内的闭集概率（0–1）；没有凑满 3 轮有效回复时为空。
    pub probability: Option<f64>,
}

/// 所选（或供应商声称）的模型在排名中的位置。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Claimed {
    pub model: String,
    /// 从 1 开始；为空表示参考库里没有这个模型，此时不能得出「不一致」的结论。
    pub rank: Option<usize>,
}

/// 单轮回复的有效性。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Round {
    pub parsed_numbers: usize,
    pub minimum_numbers: u64,
    pub accepted: bool,
}

/// 返回给前端的评分结果。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub verdict: Verdict,
    pub candidates: Vec<Candidate>,
    pub claimed: Claimed,
    pub rounds: Vec<Round>,
}

/// 随机生成 `rounds` 道题。同批账号共用同一组题目，保持测智「同题比较」的前提。
pub(super) fn challenges(rounds: usize) -> Result<Vec<Challenge>, String> {
    if !(1..=MAX_ROUNDS).contains(&rounds) {
        return Err("pelican.error.invalidRequest".into());
    }
    Ok(lmfpd::generate_challenges(rounds)
        .map_err(|error| format!("pelican.error.fingerprintScoring: {error}"))?
        .into_iter()
        .map(|challenge| Challenge {
            prompt: challenge.prompt,
            expected_count: challenge.expected_count,
        })
        .collect())
}

/// 取得评分器，必要时下载参考数据。
///
/// SDK 的加载是阻塞式的，必须放进 `spawn_blocking`。这里不再套超时：SDK 对每次下载
/// 已有上限，而外层超时并不能真正中止阻塞线程，只会导致重复下载。
async fn detector() -> Result<Arc<lmfpd::Detector>, String> {
    DETECTOR
        .get_or_try_init(|| async {
            tokio::task::spawn_blocking(|| lmfpd::Detector::load(&lmfpd::LoadOptions::default()))
                .await
                .map_err(|error| format!("pelican.error.fingerprintData: {error}"))?
                .map(Arc::new)
                .map_err(|error| format!("pelican.error.fingerprintData: {error}"))
        })
        .await
        .cloned()
}

/// 开始测试时提前准备参考数据，让首次下载和模型作答同时进行。
/// 失败只记日志：测试本身不依赖它，查看结果时会再试一次并把错误展示给用户。
pub(super) async fn warm_up() {
    if let Err(error) = detector().await {
        crate::modules::logger::log_warn(&format!("[Pelican] fingerprint data: {error}"));
    }
}

/// 给一个账号的全部回复评分。`claimed` 是用户选择或供应商声称的模型名。
pub(super) async fn analyze(
    challenges: &[Challenge],
    replies: Vec<String>,
    claimed: String,
) -> Result<Report, String> {
    // 题目和回复按轮次一一对应；数量对不上说明存档不完整，不能错位评分。
    if replies.is_empty() || replies.len() != challenges.len() {
        return Err("pelican.error.artifactMissing".into());
    }
    let outputs: Vec<lmfpd::Output> = replies
        .into_iter()
        .zip(challenges)
        .map(|(text, challenge)| lmfpd::Output {
            text,
            expected_count: challenge.expected_count,
        })
        .collect();
    let detector = detector().await?;
    let _slot = SCORING_SLOTS
        .acquire()
        .await
        .map_err(|_| "pelican.error.stateUnavailable".to_string())?;
    tokio::task::spawn_blocking(move || {
        detector
            // 宽松模式：允许不足 3 条有效回复时只给排名，而不是直接判为无法评分。
            .analyze(&outputs, false)
            .map(|analysis| report(analysis, claimed))
            .map_err(|error| format!("pelican.error.fingerprintScoring: {error}"))
    })
    .await
    .map_err(|error| format!("pelican.error.fingerprintScoring: {error}"))?
}

/// 把 SDK 的完整结果裁剪成界面需要的内容。
fn report(analysis: lmfpd::Analysis, claimed: String) -> Report {
    let rank = analysis
        .results
        .iter()
        .position(|result| matches_model(&result.model, &result.display_name, &claimed))
        .map(|index| index + 1);
    Report {
        verdict: match analysis.decision {
            lmfpd::Decision::Scored => Verdict::Scored,
            lmfpd::Decision::Partial => Verdict::Partial,
            lmfpd::Decision::Unscorable => Verdict::Unscorable,
            lmfpd::Decision::NotModel => Verdict::NotModel,
        },
        candidates: analysis
            .results
            .into_iter()
            .take(MAX_CANDIDATES)
            .map(|result| Candidate {
                name: result.display_name,
                family: result.family_name,
                probability: result.probability,
            })
            .collect(),
        claimed: Claimed {
            model: claimed,
            rank,
        },
        rounds: analysis
            .diagnostics
            .into_iter()
            .map(|diagnostic| Round {
                parsed_numbers: diagnostic.parsed_numbers,
                minimum_numbers: diagnostic.minimum_numbers,
                accepted: diagnostic.accepted,
            })
            .collect(),
    }
}

/// 统一模型名写法：去掉 `openai/` 之类的路由前缀，忽略大小写，并把 `.` 和 `-` 视为相同
/// （同一模型常见 `claude-x-5.5` 与 `claude-x-5-5` 两种写法）。
fn normalize_model(name: &str) -> String {
    name.trim()
        .rsplit('/')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase()
        .replace('.', "-")
}

/// 判断参考库条目是否就是所选模型。
///
/// 参考库会把指纹无法区分的模型合并成一条，显示名写作 `gpt-6-astra/6.1-sol`：
/// 斜杠后面省略了公共前缀，要补成 `gpt-6.1-sol` 再比，否则会误报「不一致」。
/// 只做精确匹配；拿不准时宁可返回不匹配，由界面提示「参考库没有，无法比对」。
fn matches_model(id: &str, display_name: &str, claimed: &str) -> bool {
    let claimed = normalize_model(claimed);
    if claimed.is_empty() {
        return false;
    }
    if normalize_model(id) == claimed {
        return true;
    }
    let mut parts = display_name.split('/');
    let first = parts.next().unwrap_or_default();
    let vendor = first.split('-').next().unwrap_or_default();
    parts.any(|part| {
        normalize_model(part) == claimed || normalize_model(&format!("{vendor}-{part}")) == claimed
    })
}

/// 合并前后两轮的输出，让多轮检测在界面上仍是一条结果。
pub(super) fn merge_outputs(
    previous: PelicanChatOutput,
    next: PelicanChatOutput,
) -> PelicanChatOutput {
    PelicanChatOutput {
        // 任意一轮用了独立的官方授权，就不能拿原账号额度计算本次消耗。
        uses_official_authorization: previous.uses_official_authorization
            || next.uses_official_authorization,
        reply: format!("{}{ROUND_SEPARATOR}{}", previous.reply, next.reply),
        usage: merge_usage(previous.usage, next.usage),
        response_id: next.response_id.or(previous.response_id),
        response_model: next.response_model.or(previous.response_model),
        // 额度是时点快照而不是增量，取最新一轮的即可。
        quota: next.quota.or(previous.quota),
    }
}

/// 逐字段累加 Token 用量。用递归而不写死字段名：不同协议的明细字段（缓存、推理等）并不一致。
fn merge_usage(previous: Option<Value>, next: Option<Value>) -> Option<Value> {
    match (previous, next) {
        (Some(Value::Object(mut previous)), Some(Value::Object(next))) => {
            for (key, value) in next {
                let merged = merge_usage(previous.remove(&key), Some(value));
                previous.insert(key, merged.unwrap_or(Value::Null));
            }
            Some(Value::Object(previous))
        }
        (Some(previous), Some(next)) => match (previous.as_u64(), next.as_u64()) {
            (Some(a), Some(b)) => Some(Value::from(a.saturating_add(b))),
            // 某一轮缺失该字段（null）时保留有值的一侧。
            _ if next.is_null() => Some(previous),
            _ => Some(next),
        },
        (previous, next) => next.or(previous),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 构造一轮只关心回复和用量的输出。
    fn output(reply: &str, usage: Option<Value>) -> PelicanChatOutput {
        PelicanChatOutput {
            uses_official_authorization: false,
            reply: reply.into(),
            usage,
            response_id: None,
            response_model: None,
            quota: None,
        }
    }

    /// 轮数越界必须拒绝；题目数量、要求的整数个数要符合 SDK 约定。
    #[test]
    fn challenges_respect_round_limits() {
        assert!(challenges(0).is_err());
        assert!(challenges(MAX_ROUNDS + 1).is_err());
        let generated = challenges(3).unwrap();
        assert_eq!(generated.len(), 3);
        assert!(generated.iter().all(|challenge| {
            (292..=332).contains(&challenge.expected_count)
                && challenge.prompt.contains(&challenge.expected_count.to_string())
        }));
    }

    /// 合并条目、路由前缀和两种版本号写法都要认得出，相近但不同的型号不能混淆。
    #[test]
    fn claimed_model_matches_exact_names_and_merged_entries() {
        let merged = ("gpt-6-astra", "gpt-6-astra/6.1-sol");
        for claimed in ["gpt-6-astra", "openai/GPT-6-Astra", "gpt-6.1-sol", "gpt-6-1-sol"] {
            assert!(matches_model(merged.0, merged.1, claimed), "{claimed}");
        }
        for claimed in ["", "gpt-6", "gpt-6.1", "gpt-6.2-astra", "gpt-6-astra-mini"] {
            assert!(!matches_model(merged.0, merged.1, claimed), "{claimed}");
        }
    }

    /// 多轮用量要累加（含嵌套明细），缺失的轮次不能把已有数据清空。
    #[test]
    fn merging_rounds_sums_usage_and_keeps_every_reply() {
        let first = json!({"input_tokens": 10, "output_tokens": 5, "output_tokens_details": {"reasoning_tokens": 2}});
        let second = json!({"input_tokens": 7, "output_tokens": 3, "output_tokens_details": {"reasoning_tokens": 1}, "total_tokens": 10});
        let merged = merge_outputs(output("1, 2", Some(first)), output("3, 4", Some(second)));
        assert_eq!(merged.reply, format!("1, 2{ROUND_SEPARATOR}3, 4"));
        let expected = json!({"input_tokens": 17, "output_tokens": 8, "output_tokens_details": {"reasoning_tokens": 3}, "total_tokens": 10});
        assert_eq!(merged.usage, Some(expected.clone()));
        assert_eq!(merge_outputs(merged, output("5", None)).usage, Some(expected));
    }

    /// 用 Dubias 官方对照样本走一遍真实流程：下载参考数据、评分、裁剪结果。
    /// 默认跳过，因为首次运行要联网；需要时加 `--include-ignored`。
    #[tokio::test]
    #[ignore = "首次运行需要联网下载约 7.5 MB 参考数据"]
    async fn scores_official_samples_with_real_reference_data() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("codex_pelican_fingerprint_cases.json")).unwrap();
        for case in cases {
            let outputs = case["outputs"].as_array().unwrap();
            let challenges: Vec<Challenge> = outputs
                .iter()
                .map(|output| Challenge {
                    prompt: String::new(),
                    expected_count: output["expectedCount"].as_u64().unwrap(),
                })
                .collect();
            let replies = outputs
                .iter()
                .map(|output| output["text"].as_str().unwrap().to_string())
                .collect();
            let prediction = case["prediction"].as_str().unwrap_or_default();
            // 带上路由前缀，顺便验证真实参考库里的名称匹配。
            let claimed = format!("vendor/{prediction}");
            let report = analyze(&challenges, replies, claimed).await.unwrap();
            assert_eq!(report.rounds.len(), challenges.len(), "{}", case["name"]);
            match case["decision"].as_str().unwrap() {
                "scored" => {
                    assert_eq!(report.verdict, Verdict::Scored);
                    assert_eq!(report.claimed.rank, Some(1));
                    assert_eq!(report.candidates.len(), MAX_CANDIDATES);
                    assert!(report.candidates[0].probability.unwrap() > 0.99);
                }
                "partial" => {
                    assert_eq!(report.verdict, Verdict::Partial);
                    assert_eq!(report.claimed.rank, Some(1));
                    assert!(report.candidates[0].probability.is_none());
                }
                _ => {
                    assert_eq!(report.verdict, Verdict::NotModel);
                    assert!(report.candidates.is_empty());
                }
            }
        }
    }

    /// 回复数和题目数不一致时要在下载参考数据之前就报错，避免错位评分。
    #[tokio::test]
    async fn analyze_rejects_mismatched_rounds() {
        let challenges = challenges(3).unwrap();
        let result = analyze(&challenges, vec!["1".into()], "gpt-6-astra".into()).await;
        assert_eq!(result.unwrap_err(), "pelican.error.artifactMissing");
    }
}

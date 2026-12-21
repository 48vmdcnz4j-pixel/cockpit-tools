#[cfg(target_os = "macos")]
use swift_rs::SwiftLinker;

#[cfg(target_os = "macos")]
use std::path::PathBuf;
mod build_frontend;

#[cfg(target_os = "macos")]
fn link_macos_swift_runtime_rpaths() {
    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
}

#[cfg(target_os = "macos")]
fn link_swift_package_products(package_name: &str) {
    // Use the same DEBUG value as swift-rs when choosing SwiftPM configuration.
    let configuration = if std::env::var("DEBUG").ok().as_deref() == Some("true") {
        "Debug"
    } else {
        "Release"
    };
    let products_dir = PathBuf::from(
        std::env::var("OUT_DIR").expect("OUT_DIR is required for Swift package linking"),
    )
    .join("swift-rs")
    .join(package_name)
    .join("out/Products")
    .join(configuration);
    // Xcode 27 / Swift 6.4 writes here. Keep swift-rs's original search path
    // as well, since older SwiftPM versions still use the target triple path.
    println!("cargo:rustc-link-search=native={}", products_dir.display());
}

/// 交叉编译到另一种 Mac 架构（例如在 M 系列上打 Intel 包）时，按目标架构单独编一份 Swift 组件。
///
/// 为什么需要：swift-rs 1.0.7 固定传 `--arch <本机架构>`，再用 `-Xswiftc -target` 改成目标架构。
/// Xcode 27 / Swift 6.4 的新构建系统不再理会后者，编出来仍是本机架构，链接时报
/// “Undefined symbols for architecture x86_64”。
///
/// 必须在 `SwiftLinker::link()` 之前调用：同名静态库以先登记的搜索路径为准，
/// 这样 rustc 会选中这里编出的正确架构，而不是 swift-rs 编出的那份。
#[cfg(target_os = "macos")]
fn build_swift_package_for_cross_arch(package_name: &str, package_path: &str) {
    // 构建脚本运行在本机，所以 consts::ARCH 是本机架构；目标架构要从 cargo 的环境变量取。
    let target_arch =
        std::env::var("CARGO_CFG_TARGET_ARCH").expect("CARGO_CFG_TARGET_ARCH is required");
    if target_arch == std::env::consts::ARCH {
        return;
    }
    // Swift 把 aarch64 叫作 arm64，x86_64 两边名称相同。
    let swift_arch = if target_arch == "aarch64" {
        "arm64"
    } else {
        target_arch.as_str()
    };
    let configuration = if std::env::var("DEBUG").ok().as_deref() == Some("true") {
        "debug"
    } else {
        "release"
    };
    // 用独立目录，避免和 swift-rs 的产物互相覆盖。
    let build_path = PathBuf::from(
        std::env::var("OUT_DIR").expect("OUT_DIR is required for Swift package linking"),
    )
    .join("swift-cross")
    .join(package_name);
    let status = std::process::Command::new("swift")
        .current_dir(package_path)
        .args([
            "build",
            "-c",
            configuration,
            "--arch",
            swift_arch,
            "--build-path",
        ])
        .arg(&build_path)
        .status()
        .expect("Failed to run swift build");
    assert!(
        status.success(),
        "Failed to compile Swift package {package_name} for {swift_arch}"
    );
    // SwiftPM 始终会建立 <build-path>/<release|debug> 链接，指向实际产物目录，新旧版本通用。
    println!(
        "cargo:rustc-link-search=native={}",
        build_path.join(configuration).display()
    );
}

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    // Build-script cfg describes the host, not the binary being linked. Reserve
    // 8 MiB for the Windows MSVC host application even when cross-compiling.
    // Scope the flag to the application binary, not the library or sidecars.
    let target = std::env::var("TARGET").expect("TARGET is required");
    if target.ends_with("-windows-msvc") {
        println!("cargo:rustc-link-arg-bin=cockpit-tools=/STACK:8388608");
    }
    build_frontend::verify_production_frontend(&target);
    println!("cargo:rustc-env=COCKPIT_RUST_TARGET={target}");

    // The cfg gate selects the build host. Only link Swift for a macOS target,
    // otherwise macOS-to-Windows builds inherit Darwin-only linker arguments.
    #[cfg(target_os = "macos")]
    if target.ends_with("-apple-darwin") {
        build_swift_package_for_cross_arch("MacosNativeMenuSwift", "native/macos-native-menu");
        SwiftLinker::new("12.0")
            .with_package("MacosNativeMenuSwift", "native/macos-native-menu")
            .link();
        link_swift_package_products("MacosNativeMenuSwift");
        link_macos_swift_runtime_rpaths();
    }

    tauri_build::build()
}

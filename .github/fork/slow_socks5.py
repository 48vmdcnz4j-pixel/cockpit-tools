"""模拟一个普通的收费 SOCKS5 代理：有延迟、每个连接带宽有限，并统计每个目标走了多少流量。

用法：python3 -I socks.py <端口> <单程延迟毫秒> <每个连接的带宽 KB/s> <统计文件> [用户名:密码]
"""
import asyncio, json, sys, time

PORT, DELAY, RATE, OUT = int(sys.argv[1]), int(sys.argv[2]) / 1000, int(sys.argv[3]) * 1024, sys.argv[4]
AUTH = sys.argv[5].encode().split(b":", 1) if len(sys.argv) > 5 else None
START = time.time(); STATS = {}

async def throttle(size, state):
    """按连接限速：真实代理多半如此，单个连接慢，多个连接加起来才快。"""
    now = time.time(); state[0] = max(state[0], now) + size / RATE
    await asyncio.sleep(state[0] - now)

async def pump(reader, writer, stat, key):
    """单向转发；延迟用“到点再写”实现，不影响吞吐。"""
    queue = asyncio.Queue(); state = [0.0]
    async def flush():
        """按到期时间写出。"""
        while True:
            due, data = await queue.get()
            await asyncio.sleep(max(0, due - time.time()))
            if data is None: break
            writer.write(data); await writer.drain()
        writer.close()
    task = asyncio.create_task(flush())
    try:
        while data := await reader.read(16384):
            stat[key] += len(data); await throttle(len(data), state); await queue.put((time.time() + DELAY, data))
    except Exception: pass
    await queue.put((time.time() + DELAY, None))
    try: await task
    except Exception: pass

async def handle(reader, writer):
    """处理一个 SOCKS5 连接。"""
    try:
        head = await reader.readexactly(2); await reader.readexactly(head[1]); await asyncio.sleep(2 * DELAY)
        writer.write(b"\x05\x02" if AUTH else b"\x05\x00")
        if AUTH:
            _, n = await reader.readexactly(2); user = await reader.readexactly(n)
            n = (await reader.readexactly(1))[0]; password = await reader.readexactly(n); await asyncio.sleep(2 * DELAY)
            ok = [user, password] == AUTH; writer.write(b"\x01" + (b"\x00" if ok else b"\x01"))
            if not ok: return writer.close()
        _, _, _, kind = await reader.readexactly(4)
        if kind == 3: host = (await reader.readexactly((await reader.readexactly(1))[0])).decode()
        elif kind == 1: host = ".".join(map(str, await reader.readexactly(4)))
        else: await reader.readexactly(16); host = "ipv6"
        port = int.from_bytes(await reader.readexactly(2), "big"); await asyncio.sleep(2 * DELAY)
        stat = STATS.setdefault(host, {"first": round(time.time() - START, 1), "conns": 0, "up": 0, "down": 0}); stat["conns"] += 1
        up_reader, up_writer = await asyncio.wait_for(asyncio.open_connection(host, port), 15)
        writer.write(b"\x05\x00\x00\x01" + bytes(6))
        await asyncio.gather(pump(reader, up_writer, stat, "up"), pump(up_reader, writer, stat, "down"))
    except Exception:
        try: writer.write(b"\x05\x05\x00\x01" + bytes(6)); writer.close()
        except Exception: pass

async def main():
    """启动服务，每秒把统计写进文件。"""
    server = await asyncio.start_server(handle, "127.0.0.1", PORT)
    async with server:
        while True:
            json.dump(STATS, open(OUT, "w")); await asyncio.sleep(1)
asyncio.run(main())

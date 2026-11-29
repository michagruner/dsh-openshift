#!/usr/bin/env python3
"""Redis integration tests for the Kong dsh-quota Lua scripts."""
from pathlib import Path
import re
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "dsh-quota-plugin"
CONTAINER = "dsh-quota-redis-test"
WINDOWS = [("rolling", 18000), ("weekly", 604800), ("monthly", 2592000)]
SCRIPTS = {}


def run(*args, check=True):
    return subprocess.run(args, text=True, capture_output=True, check=check)


def redis(*args):
    result = run("docker", "exec", CONTAINER, "redis-cli", "--raw", *map(str, args))
    return result.stdout.strip().splitlines()


def now_and_starts():
    now = int(redis("TIME")[0])
    return now, [now // seconds * seconds for _, seconds in WINDOWS]


def keys(user, starts, reservation=None):
    prefix = f"{{dsh-quota:{user}:vllm}}:"
    result = []
    for (name, _), start in zip(WINDOWS, starts):
        result.extend([
            f"{prefix}requests:{name}:{start}",
            f"{prefix}tokens-used:{name}:{start}",
            f"{prefix}tokens-reserved:{name}:{start}",
        ])
    if reservation is not None:
        result.extend([f"{prefix}reservation:{reservation}", f"{prefix}pending"])
    return result


def limits(request_limits, token_limits):
    result = []
    for (_, seconds), request, token in zip(WINDOWS, request_limits, token_limits):
        result.extend([seconds, request, token])
    return result


def evaluate(script, script_keys, args):
    return redis("EVAL", SCRIPTS[script], len(script_keys), *script_keys, *args)


def main():
    source = (PLUGIN / "quota.lua").read_text()
    SCRIPTS.update({
        name: re.search(rf"M\.{name}_script = \[\[(.*?)\]\]", source, re.S).group(1)
        for name in ("admit", "status", "settle")
    })
    with tempfile.TemporaryDirectory() as tmp:
        for name, body in SCRIPTS.items():
            Path(tmp, f"{name}.lua").write_text(body)
        run("docker", "rm", "-f", CONTAINER, check=False)
        run("docker", "run", "-d", "--rm", "--name", CONTAINER, "redis:7-alpine")
        try:
            for _ in range(50):
                if redis("PING") == ["PONG"]:
                    break
                time.sleep(0.1)
            else:
                raise RuntimeError("Redis did not start")
            for name in SCRIPTS:
                run("docker", "cp", str(Path(tmp, f"{name}.lua")), f"{CONTAINER}:/tmp/{name}.lua")

            redis("FLUSHALL")
            _, starts = now_and_starts()
            policy = limits([1, 0, 0], [100, 0, 0])
            first = evaluate("admit", keys("alice", starts, "r1"), ["r1", 21600000, 100, *policy, *starts])
            assert first[0] == "1", first
            second = evaluate("admit", keys("alice", starts, "r2"), ["r2", 21600000, 1, *policy, *starts])
            assert second[:3] == ["0", "1", "requests"], second
            assert redis("GET", keys("alice", starts)[0]) == ["1"], (redis("KEYS", "*"), redis("GET", keys("alice", starts)[0]))
            assert redis("GET", keys("alice", starts)[2]) == ["100"], redis("GET", keys("alice", starts)[2])

            token_policy = limits([0, 0, 0], [100, 0, 0])
            denied = evaluate("admit", keys("bob", starts, "r3"), ["r3", 21600000, 101, *token_policy, *starts])
            assert denied[:3] == ["0", "1", "tokens"], denied
            assert redis("EXISTS", *keys("bob", starts)) == ["0"]

            settled = evaluate("settle", keys("alice", starts, "r1"), [40, "settled", int(time.time() * 1000), "r1"])
            assert settled == ["settled", "40"], settled
            assert redis("GET", keys("alice", starts)[1]) == ["40"]
            assert redis("GET", keys("alice", starts)[2]) == ["0"]
            duplicate = evaluate("settle", keys("alice", starts, "r1"), [40, "settled", int(time.time() * 1000), "r1"])
            assert duplicate == ["settled"], duplicate
            assert redis("GET", keys("alice", starts)[1]) == ["40"]

            carol_args = ["r4", 21600000, 500, *limits([10, 0, 0], [1000, 0, 0]), *starts]
            argv_check = redis("EVAL", "return {ARGV[5],ARGV[8],ARGV[11],#ARGV}", 0, *carol_args)
            assert argv_check == ["10", "0", "0", "15"], (argv_check, carol_args)
            carol = evaluate("admit", keys("carol", starts, "r4"), carol_args)
            assert carol[0] == "1", (carol, ["r4", 21600000, 500, *limits([10, 0, 0], [1000, 0, 0]), *starts])
            released = evaluate("settle", keys("carol", starts, "r4"), [0, "released", int(time.time() * 1000), "r4"])
            assert released == ["released", "0"], released
            assert redis("GET", keys("carol", starts)[1]) in ([], ["0"])
            assert redis("GET", keys("carol", starts)[2]) == ["0"]

            status = evaluate("status", keys("alice", starts), policy)
            assert status[1:4] == ["1", "40", "0"], status
            print("Redis quota scripts: admission, denial, settlement, release, duplicate and status checks passed")
        finally:
            run("docker", "rm", "-f", CONTAINER, check=False)


if __name__ == "__main__":
    main()

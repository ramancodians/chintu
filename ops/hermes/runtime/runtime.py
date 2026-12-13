"""Run Hermes and bridge only its two private, generation-specific transports."""

import asyncio
from contextlib import suppress
import ctypes
import fcntl
import json
import os
from pathlib import Path
import re
import resource
import runpy
import signal
import socket
import stat
import sys
import tempfile

GATEWAY_HOST = "127.0.0.1"
GATEWAY_PORT = 8642
MODEL_PORT = 8643
MAX_CONNECTIONS = 32
IDLE_SECONDS = 90
STATE = Path("/opt/data")
IPC = Path("/run/chintu-ipc")
ASSETS = Path(__file__).resolve().parent
BUNDLED_SKILLS_MARKER = ".no-bundled-skills"
LANE_ENV = "CHINTU_HERMES_LANE"
MODEL_ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*/[a-zA-Z0-9][a-zA-Z0-9_.:-]*")


async def pipe(reader, writer):
    while block := await asyncio.wait_for(reader.read(65536), IDLE_SECONDS):
        writer.write(block)
        await asyncio.wait_for(writer.drain(), IDLE_SECONDS)
    if writer.can_write_eof():
        writer.write_eof()


class Relay:
    """Forward streams byte for byte, with backpressure and a bounded connection count."""

    def __init__(self, connect):
        self.connect = connect
        self.connections = set()

    def accept(self, reader, writer):
        if len(self.connections) >= MAX_CONNECTIONS:
            writer.close()
            return
        connection = asyncio.create_task(self.forward(reader, writer))
        self.connections.add(connection)
        connection.add_done_callback(self.connections.discard)

    async def forward(self, reader, writer):
        upstream_writer = None
        pipes = []
        try:
            upstream_reader, upstream_writer = await asyncio.wait_for(self.connect(), 5)
            pipes = [
                asyncio.create_task(pipe(reader, upstream_writer)),
                asyncio.create_task(pipe(upstream_reader, writer)),
            ]
            await asyncio.gather(*pipes)
        except (OSError, TimeoutError):
            # Startup races, disconnects, and idle sockets do not affect other calls.
            pass
        finally:
            for task in pipes:
                task.cancel()
            await asyncio.gather(*pipes, return_exceptions=True)
            for stream in (writer, upstream_writer):
                if stream is not None:
                    stream.close()
                    with suppress(OSError, TimeoutError):
                        await asyncio.wait_for(stream.wait_closed(), 2)

    async def close(self):
        for connection in self.connections.copy():
            connection.cancel()
        await asyncio.gather(*self.connections, return_exceptions=True)


def replace_text(path, value):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as staging:
        temporary_path = Path(staging.name)
        try:
            staging.write(value)
            staging.close()
            temporary_path.replace(path)
        finally:
            temporary_path.unlink(missing_ok=True)


def parse_model_routes(raw, default):
    if not raw or len(raw) > 4096:
        raise ValueError("Invalid model route configuration")
    routes = json.loads(raw)
    if not isinstance(routes, dict) or default not in routes:
        raise ValueError("Invalid model route configuration")
    for alias, model in routes.items():
        if alias != model or len(alias) > 128 or MODEL_ID.fullmatch(alias) is None:
            raise ValueError("Invalid model route configuration")
    return {alias: {"model": model} for alias, model in routes.items()}


def verify_customer_mounts():
    mounts = {}
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        before, after = line.split(" - ", 1)
        fields = before.split()
        mounts[fields[4]] = (after.split()[0], set(fields[5].split(",")))
    if "ro" not in mounts.get("/", (None, set()))[1]:
        raise RuntimeError("Customer runtime requires a read-only root filesystem")
    for mount in (STATE, Path("/tmp")):
        filesystem, options = mounts.get(str(mount), (None, set()))
        if filesystem != "tmpfs" or not {"rw", "nosuid", "nodev", "noexec"} <= options:
            raise RuntimeError("Customer runtime requires dedicated temporary storage")
    state = STATE.lstat()
    if (state.st_uid, state.st_gid) != (10000, 10000) or stat.S_IMODE(state.st_mode) != 0o700:
        raise RuntimeError("Customer runtime requires private temporary storage")


def verify_customer_swap():
    # With a private cgroup-v2 namespace a root group points at this container's
    # own accounting and limits. Check the enforced setting, not Docker's request.
    with suppress(OSError):
        groups = Path("/proc/self/cgroup").read_text().splitlines()
        if "0::/" in groups and Path("/sys/fs/cgroup/memory.swap.max").read_text().strip() == "0":
            return
    swaps = Path("/proc/swaps").read_text().splitlines()
    if len(swaps) != 1 or not swaps[0].startswith("Filename"):
        raise RuntimeError("Customer runtime requires swap to be disabled")


def disable_customer_core_dumps():
    if resource.getrlimit(resource.RLIMIT_CORE) != (0, 0):
        raise RuntimeError("Customer runtime requires a zero core-dump limit")
    # Linux may ignore RLIMIT_CORE for a host pipe-based core collector. Mark
    # both the relay and its gateway process non-dumpable after each exec.
    set_dumpable = 4  # Linux PR_SET_DUMPABLE
    if ctypes.CDLL(None, use_errno=True).prctl(set_dumpable, 0, 0, 0, 0) != 0:
        raise RuntimeError("Customer runtime cannot disable process dumps")


def configure(home, model, model_routes):
    home.mkdir(mode=0o700, exist_ok=True)
    home_info = home.lstat()
    if (
        not stat.S_ISDIR(home_info.st_mode)
        or home_info.st_uid != os.getuid()
        or stat.S_IMODE(home_info.st_mode) != 0o700
    ):
        raise RuntimeError("Unexpected Hermes profile home")
    replace_text(home / BUNDLED_SKILLS_MARKER, "")
    base = (ASSETS / "SOUL.md").read_text(encoding="utf-8")
    excerpts = [base]
    for skill in ("chintu-reception", "chintu-forms"):
        source = (ASSETS / (skill + ".md")).read_text(encoding="utf-8")
        _, _, body = source.split("---\n", 2)
        excerpts.append(body.strip())
    # The API toolset is deliberately empty. Put the visitor skills directly in
    # the system context instead of exposing Hermes skill or filesystem tools.
    replace_text(home / "SOUL.md", "\n\n".join(excerpts))
    settings = {
        # A route only selects the model. Every alias uses the same private broker.
        "gateway": {"platforms": {"api_server": {"extra": {"model_routes": model_routes}}}},
        "platform_toolsets": {"api_server": []},
        "mcp_servers": {},
        "model": {
            "default": model,
            "provider": "custom",
            "base_url": f"http://{GATEWAY_HOST}:{MODEL_PORT}/v1",
            "api_key": "${CHINTU_HERMES_MODEL_KEY}",
            "api_mode": "chat_completions",
            "context_length": 65536,
        },
        "memory": {"memory_enabled": False, "user_profile_enabled": False},
        "sessions": {"write_json_snapshots": False},
        "skills": {"external_dirs": [], "inline_shell": False},
        "curator": {"enabled": False},
        "kanban": {"dispatch_in_gateway": False},
        "webapp": {"enabled": False},
    }
    replace_text(home / "config.yaml", json.dumps(settings) + "\n")


def gateway_environment(home, gateway_key, model_key, lane):
    return {
        "PATH": "/opt/hermes/.venv/bin:/usr/bin:/bin",
        "LANG": "C.UTF-8",
        "HOME": str(home),
        "XDG_CACHE_HOME": str(home / "xdg-cache"),
        "XDG_CONFIG_HOME": str(home / "xdg-config"),
        "XDG_DATA_HOME": str(home / "xdg-data"),
        "XDG_STATE_HOME": str(home / "xdg-state"),
        "XDG_RUNTIME_DIR": str(home / "xdg-runtime"),
        "TMPDIR": "/tmp",
        "TEMP": "/tmp",
        "TMP": "/tmp",
        "HERMES_HOME": str(home),
        "HERMES_DISABLE_LAZY_INSTALLS": "1",
        "HERMES_WRITE_SAFE_ROOT": str(home),
        "HERMES_DUMP_REQUEST_STDOUT": "0",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONUNBUFFERED": "1",
        "API_SERVER_ENABLED": "true",
        "API_SERVER_HOST": GATEWAY_HOST,
        "API_SERVER_PORT": str(GATEWAY_PORT),
        "API_SERVER_KEY": gateway_key,
        "CHINTU_HERMES_MODEL_KEY": model_key,
        LANE_ENV: lane,
    }


async def serve(home, gateway_key, model_key, lane):
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(signum, stop.set)
    model_socket = IPC / "model.sock"
    gateway_socket = IPC / "gateway.sock"

    async def open_model():
        if not stat.S_ISSOCK(model_socket.lstat().st_mode):
            raise ConnectionError("Model transport is unavailable")
        return await asyncio.open_unix_connection(model_socket)

    model_relay = Relay(open_model)
    ingress_relay = Relay(lambda: asyncio.open_connection(GATEWAY_HOST, GATEWAY_PORT))
    model_server = await asyncio.start_server(model_relay.accept, GATEWAY_HOST, MODEL_PORT)
    try:
        # Bind explicitly so asyncio cannot replace an existing socket path.
        ingress_socket = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        inode = None
        ingress_server = None
        try:
            ingress_socket.bind(str(gateway_socket))
            inode = gateway_socket.lstat().st_ino
            # Only the generation leaf is mounted in the container. Its host parent
            # is private, and both endpoints also require instance bearer keys.
            gateway_socket.chmod(0o666)
            ingress_server = await asyncio.start_unix_server(ingress_relay.accept, sock=ingress_socket)
            if lane == "customer":
                command = [str(Path(__file__).resolve()), "--customer-gateway"]
                stdio = {"stdout": asyncio.subprocess.DEVNULL, "stderr": asyncio.subprocess.DEVNULL}
            else:
                command = ["-m", "hermes_cli.main", "gateway", "run", "--quiet"]
                stdio = {}
            gateway = await asyncio.create_subprocess_exec(
                sys.executable,
                *command,
                cwd=home,
                env=gateway_environment(home, gateway_key, model_key, lane),
                **stdio,
            )
            shutdown = asyncio.create_task(stop.wait())
            finished = asyncio.create_task(gateway.wait())
            try:
                await asyncio.wait((shutdown, finished), return_when=asyncio.FIRST_COMPLETED)
                if finished.done():
                    code = finished.result()
                    return code if code >= 0 else 128 - code
                with suppress(ProcessLookupError):
                    gateway.terminate()
                try:
                    await asyncio.wait_for(asyncio.shield(finished), timeout=8)
                except TimeoutError:
                    with suppress(ProcessLookupError):
                        gateway.kill()
                    await finished
                return 0
            finally:
                shutdown.cancel()
                await asyncio.gather(shutdown, return_exceptions=True)
        finally:
            if ingress_server is not None:
                ingress_server.close()
            else:
                ingress_socket.close()
            await ingress_relay.close()
            if ingress_server is not None:
                await ingress_server.wait_closed()
            with suppress(FileNotFoundError):
                if inode is not None and gateway_socket.lstat().st_ino == inode:
                    gateway_socket.unlink()
    finally:
        model_server.close()
        await model_relay.close()
        await model_server.wait_closed()


def main():
    if os.getuid() != 10000 or os.getgid() != 10000:
        print("Chintu Hermes requires the image's non-root UID and GID", file=sys.stderr)
        return 1
    os.umask(0o077)
    try:
        lane = os.environ.get(LANE_ENV, "workspace")
        if lane not in ("workspace", "customer"):
            raise RuntimeError("Unknown Hermes runtime lane")
        if sys.argv[1:] == ["--customer-gateway"] and lane == "customer":
            disable_customer_core_dumps()
            sys.argv[1:] = ["gateway", "run", "--quiet"]
            runpy.run_module("hermes_cli.main", run_name="__main__", alter_sys=True)
            return 0
        if lane == "customer":
            verify_customer_mounts()
            verify_customer_swap()
            disable_customer_core_dumps()
        else:
            marker = (STATE / ".chintu-volume-v1").lstat()
            if not stat.S_ISREG(marker.st_mode) or (marker.st_uid, marker.st_gid) != (10000, 10000):
                raise RuntimeError("Unexpected Hermes data volume")
        gateway_key = os.environ["CHINTU_HERMES_GATEWAY_KEY"]
        model_key = os.environ["CHINTU_HERMES_MODEL_KEY"]
        model = os.environ["CHINTU_HERMES_MODEL"]
        model_routes = parse_model_routes(os.environ["CHINTU_HERMES_MODEL_ROUTES"], model)
        home = STATE / "profile"
        lock_path = STATE / ".chintu-gateway.lock"
        lock = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            # Volume scope survives lease changes. A second container can never
            # write the same profile or SQLite state while its predecessor is alive.
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            configure(home, model, model_routes)
            (home / "xdg-runtime").mkdir(mode=0o700, exist_ok=True)
            return asyncio.run(serve(home, gateway_key, model_key, lane))
        finally:
            os.close(lock)
    except (OSError, KeyError, ValueError, RuntimeError) as error:
        print(f"Chintu Hermes could not start ({type(error).__name__})", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())

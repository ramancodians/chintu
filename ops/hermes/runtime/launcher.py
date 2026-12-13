"""Run a generation-scoped Chintu Hermes gateway on the local Linux daemon."""

import argparse
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
from uuid import UUID

PREFIX = "com.chintu.hermes."
OWNER = {PREFIX + "managed": "1"}
IMAGE_LABEL = PREFIX + "runtime"
IMAGE_VERSION = "2"
STATE_MOUNT = "/opt/data"
IPC_MOUNT = "/run/chintu-ipc"
RUNTIME_UID = "10000:10000"
TEMP_TMPFS = "rw,nodev,nosuid,noexec,size=64m,mode=1777"
CUSTOMER_TMPFS = "rw,nodev,nosuid,noexec,size=64m,mode=0700,uid=10000,gid=10000"
LANE_ENV = "CHINTU_HERMES_LANE"
KEYS = ("CHINTU_HERMES_GATEWAY_KEY", "CHINTU_HERMES_MODEL_KEY")
MODEL_ROUTES_ENV = "CHINTU_HERMES_MODEL_ROUTES"
PROFILE = re.compile(r"chintu-business-[a-f0-9]{32}")
IMAGE = re.compile(r"(?:[a-z0-9][a-z0-9./:_-]*@)?sha256:[a-f0-9]{64}")
MODEL = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,199}")


class LauncherError(Exception):
    pass


def docker(*arguments, missing=None):
    try:
        result = subprocess.run(
            ["docker", *arguments], capture_output=True, text=True, timeout=45, check=False
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise LauncherError(f"Docker {arguments[0]} could not finish") from error
    if result.returncode:
        if missing and missing in result.stderr:
            return None
        # Docker's arguments and output can carry runtime configuration. Report the operation only.
        raise LauncherError(f"Docker {arguments[0]} {arguments[1]} failed")
    return result.stdout.strip()


def labels_for(profile, generation):
    return {**OWNER, PREFIX + "profile": profile, PREFIX + "generation": str(generation)}


def require_labels(actual, expected, subject):
    if any((actual or {}).get(key) != value for key, value in expected.items()):
        raise LauncherError(f"{subject} labels do not match the runtime identity")


def container_identity(args):
    labels = {**labels_for(args.profile, args.generation), PREFIX + "instance": args.instance}
    if args.lane == "customer":
        labels[PREFIX + "lane"] = args.lane
    return labels


def container_name(args):
    suffix = "-customer" if args.lane == "customer" else ""
    return "chintu-hermes-" + args.instance + suffix


def volume_name(profile, generation):
    return f"{profile}-g{generation}"


def require_local_daemon():
    endpoint = os.environ.get("DOCKER_HOST")
    if not endpoint or os.environ.get("DOCKER_CONTEXT"):
        endpoint = json.loads(docker("context", "inspect", "--format={{json .Endpoints.docker.Host}}"))
    if not isinstance(endpoint, str) or not endpoint.startswith("unix:///"):
        raise LauncherError("Use a locally configured Linux Docker Unix socket")


def inspect_container(name):
    output = docker("container", "inspect", name, missing="No such container:")
    if output is None:
        return None
    [record] = json.loads(output)
    return record


def validate_ipc(directory):
    if not directory.is_absolute() or directory.resolve(strict=True) != directory:
        raise LauncherError("Use an existing absolute, canonical IPC directory")
    if any(char in str(directory) for char in (",", '"', "\n", "\r")):
        raise LauncherError("Invalid Docker IPC mount path")
    # Linux sockaddr_un.sun_path is 108 bytes including its terminating NUL.
    if len(os.fsencode(directory / "gateway.sock")) >= 108:
        raise LauncherError("IPC directory exceeds the Linux Unix socket path limit")
    context = directory.lstat()
    parent = directory.parent.lstat()
    if (
        not stat.S_ISDIR(context.st_mode)
        or not stat.S_ISDIR(parent.st_mode)
        or context.st_uid != os.getuid()
        or parent.st_uid != os.getuid()
        or stat.S_IMODE(context.st_mode) != 0o777
        or (stat.S_IMODE(parent.st_mode) & 0o027) != 0
    ):
        raise LauncherError("Use a launcher-owned IPC leaf (0777) inside a private launcher-owned directory")
    model = (directory / "model.sock").lstat()
    if not stat.S_ISSOCK(model.st_mode) or model.st_uid != os.getuid() or stat.S_IMODE(model.st_mode) != 0o666:
        raise LauncherError("Expected the launcher's model.sock in the IPC leaf (0666)")


def require_runtime_keys():
    values = [os.environ.get(key, "") for key in KEYS]
    if any(not re.fullmatch(r"[A-Za-z0-9_-]{16,256}", value) for value in values):
        raise LauncherError("Both per-instance runtime bearer keys are required")
    if len(set(values)) != len(values):
        raise LauncherError("Gateway and model keys must be distinct")


def ensure_volume(name, labels):
    create_labels = [f"--label={key}={value}" for key, value in labels.items()]
    docker("volume", "create", "--driver=local", *create_labels, name)
    [existing] = json.loads(docker("volume", "inspect", name))
    require_labels(existing.get("Labels"), labels, "Persistent volume")
    if existing.get("Driver") != "local" or existing.get("Options") not in (None, {}):
        raise LauncherError("Persistent volume must use the built-in local driver without overrides")


def stop(args):
    name = container_name(args)
    existing = inspect_container(name)
    if existing is None:
        return
    require_labels(existing["Config"].get("Labels"), container_identity(args), "Container")
    identifier = existing["Id"]
    if not re.fullmatch(r"[a-f0-9]{64}", identifier):
        raise LauncherError("Docker did not return an immutable container ID")
    if existing["State"]["Running"]:
        docker("container", "stop", "--timeout=12", identifier, missing="No such container:")
    docker("container", "rm", identifier, missing="No such container:")


def verify_customer_storage(container, mounts):
    host = container["HostConfig"]
    if (
        host.get("Tmpfs") != {"/tmp": TEMP_TMPFS, STATE_MOUNT: CUSTOMER_TMPFS}
        or not host.get("ReadonlyRootfs")
        or host.get("LogConfig", {}).get("Type") != "none"
        or host.get("CgroupnsMode") != "private"
        or host.get("Memory", 0) <= 0
        or host.get("MemorySwap") != host["Memory"]
        or {"Name": "core", "Hard": 0, "Soft": 0} not in (host.get("Ulimits") or [])
        or any(
            mount["Type"] != "tmpfs" or destination not in (STATE_MOUNT, "/tmp")
            for destination, mount in mounts.items()
            if destination != IPC_MOUNT
        )
    ):
        raise LauncherError("Customer runtime requires private RAM-only storage and no retained logs")


def verify_container(args, container, image_id):
    config = container["Config"]
    require_labels(config.get("Labels"), container_identity(args), "Container")
    mounts = {item["Destination"]: item for item in container["Mounts"]}
    ipc = mounts.get(IPC_MOUNT, {})
    identifier = container["Id"]
    if (
        not re.fullmatch(r"[a-f0-9]{64}", identifier)
        or container["Image"] != image_id
        or config.get("User") != RUNTIME_UID
        or f"{LANE_ENV}={args.lane}" not in (config.get("Env") or [])
        or container["HostConfig"]["NetworkMode"] != "none"
        or ipc.get("Type") != "bind"
        or ipc.get("Source") != str(args.ipc)
    ):
        raise LauncherError("Existing instance does not match the requested container")
    if args.lane == "customer":
        verify_customer_storage(container, mounts)
    elif mounts.get(STATE_MOUNT, {}).get("Name") != volume_name(args.profile, args.generation):
        raise LauncherError("Workspace volume does not match the runtime identity")
    return identifier


def start(args):
    require_runtime_keys()
    if not os.environ.get(MODEL_ROUTES_ENV):
        raise LauncherError("The configured model routes are required")
    validate_ipc(args.ipc)

    # The operator has already obtained and verified this image. Launching a profile never pulls one.
    [image] = json.loads(docker("image", "inspect", args.image))
    config = image["Config"]
    if (
        (config.get("Labels") or {}).get(IMAGE_LABEL) != IMAGE_VERSION
        or config.get("User") != RUNTIME_UID
        or set(config.get("Volumes") or {}) != {STATE_MOUNT}
    ):
        raise LauncherError("Image does not implement the Chintu runtime contract")

    name = container_name(args)
    labels = container_identity(args)
    existing = inspect_container(name)
    if existing is not None:
        verify_container(args, existing, image["Id"])
        if not existing["State"]["Running"]:
            raise LauncherError("Existing instance is stopped")
        return

    if os.path.lexists(args.ipc / "gateway.sock"):
        raise LauncherError("Expected an unused gateway socket path")
    if args.lane == "customer":
        storage_args = (
            f"--tmpfs={STATE_MOUNT}:{CUSTOMER_TMPFS}",
            "--log-driver=none",
            "--cgroupns=private",
            "--ulimit=core=0:0",
        )
    else:
        volume = volume_name(args.profile, args.generation)
        ensure_volume(volume, labels_for(args.profile, args.generation))
        storage_args = (
            f"--mount=type=volume,source={volume},target={STATE_MOUNT}",
            "--log-driver=local",
            "--log-opt=max-size=10m",
            "--log-opt=max-file=2",
        )

    docker(
        "container",
        "create",
        "--pull=never",
        "--name=" + name,
        "--user=" + RUNTIME_UID,
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit=96",
        "--memory=1g",
        "--memory-swap=1g",
        "--cpus=1",
        "--init",
        "--restart=no",
        f"--tmpfs=/tmp:{TEMP_TMPFS}",
        f"--mount=type=bind,source={args.ipc},target={IPC_MOUNT},bind-propagation=rprivate",
        *storage_args,
        *[f"--label={key}={value}" for key, value in labels.items()],
        *[f"--env={key}" for key in (*KEYS, MODEL_ROUTES_ENV)],
        f"--env=CHINTU_HERMES_MODEL={args.model}",
        f"--env={LANE_ENV}={args.lane}",
        args.image,
    )
    created = inspect_container(name)
    if created is None:
        raise LauncherError("Created runtime is unavailable")
    identifier = verify_container(args, created, image["Id"])
    docker("container", "start", identifier)


def parse_args(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for command in ("start", "stop"):
        action = commands.add_parser(command)
        action.add_argument("--instance", required=True)
        action.add_argument("--profile", required=True)
        action.add_argument("--generation", required=True, type=int)
        action.add_argument("--lane", choices=("workspace", "customer"), default="workspace")
        if command == "start":
            action.add_argument("--image", required=True)
            action.add_argument("--ipc", required=True, type=Path)
            action.add_argument("--model", required=True)
    args = parser.parse_args(argv)
    try:
        instance = UUID(args.instance)
    except ValueError:
        parser.error("--instance must be a canonical UUID")
    if str(instance) != args.instance:
        parser.error("--instance must be a canonical UUID")
    if PROFILE.fullmatch(args.profile) is None:
        parser.error("--profile must be a Chintu business profile")
    if not 1 <= args.generation <= 2**31 - 1:
        parser.error("--generation must be a positive 32-bit integer")
    if args.command == "start" and (not IMAGE.fullmatch(args.image) or not MODEL.fullmatch(args.model)):
        parser.error("Use an immutable SHA-256 image reference and a valid model ID")
    return args


def main(argv=None):
    args = parse_args(argv)
    if sys.platform != "linux":
        print("Chintu Hermes runtime launcher requires a Linux Docker daemon", file=sys.stderr)
        return 1
    try:
        require_local_daemon()
        if args.command == "start":
            start(args)
        else:
            stop(args)
        return 0
    except (LauncherError, OSError, ValueError, KeyError) as error:
        print(f"Chintu Hermes runtime: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())

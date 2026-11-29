"""Explicit Linux-only enclosure for one test-owned shared service fixture."""
import argparse
import array
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile


class Refused(Exception):
    pass


def require(ok, message):
    if not ok:
        raise Refused(message)


def emit(phase, **fields):
    print(json.dumps(dict(phase=phase, **fields), sort_keys=True), flush=True)


class Admission:
    def __init__(self):
        self.sealed = False

    def launch(self, start):
        if self.sealed:
            raise Refused('sealed before launch')
        return start()


def dead(fd, timeout=0):
    poller = select.poll()
    poller.register(fd, select.POLLIN)
    return any(flags & select.POLLIN for _, flags in poller.poll(timeout))


def namespace(kind, pid='self'):
    return os.readlink(f'/proc/{pid}/ns/{kind}')


def send(channel, phase, pid, expected_birth=None, **fields):
    fd = os.pidfd_open(pid)
    try:
        if expected_birth:
            stat_fields = Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()
            boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
            pidns = namespace('pid', pid).split('[')[1][:-1]
            require(expected_birth == f'v2:linux:{boot}:{pidns}:{stat_fields[19]}' and not dead(fd),
                    'pidfd could not be bound to the reported birth')
        body = json.dumps(dict(phase=phase, pid=pid, **fields)).encode()
        channel.sendmsg([body], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [fd]))])
    finally:
        os.close(fd)


def receive(channel, phase, handles):
    body, extra, flags, _ = channel.recvmsg(8192, socket.CMSG_SPACE(array.array('i').itemsize), socket.MSG_CMSG_CLOEXEC)
    fds = array.array('i')
    for level, kind, data in extra:
        if (level, kind) == (socket.SOL_SOCKET, socket.SCM_RIGHTS):
            fds.frombytes(data[:len(data) - len(data) % fds.itemsize])
    try:
        require(not flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC) and len(fds) == 1, 'missing or truncated pidfd receipt')
        receipt = json.loads(body)
        require(receipt['phase'] == phase and phase not in handles, 'unexpected namespace receipt')
        handles[phase] = fds.pop()
        return receipt
    finally:
        for fd in fds:
            os.close(fd)


def actor(channel_fd, work, temporary, fallback, uid, gid, node):
    require(os.getpid() == 1, 'actor is not namespace PID 1')
    channel = socket.socket(fileno=channel_fd)
    os.setgroups([])
    os.setgid(gid)
    os.setuid(uid)
    require(os.getresuid() == (uid,) * 3 and os.getresgid() == (gid,) * 3, 'privilege drop failed')
    pidns = namespace('pid')
    send(channel, 'init', 1, ns=pidns, uid=uid)
    command = [node, str(Path(__file__).with_name('contained-service-child.mjs')), str(work.parent), temporary, fallback, pidns]
    env = dict(PATH='/usr/bin:/bin', HOME=str(work / 'home'), TMPDIR=str(work), PROMPTOBUS_WARDEN='off',
               PROMPTOBUS_SERVICE_IDLE_MS='60000')
    child = subprocess.Popen(command, cwd=work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    child.stdin.write(b'allocate\n'); child.stdin.flush()
    allocated = json.loads(child.stdout.readline())
    require(allocated['phase'] == 'allocated' and allocated['launcher']['pid'] == child.pid, 'wrong allocator process')
    send(channel, 'allocated', child.pid, allocated['launcher']['birth'],
         directory=allocated['directory'], launcher=allocated['launcher'])
    require(channel.recv(64) == b'start', 'controller did not validate the generation')
    child.stdin.write(b'start\n'); child.stdin.flush()
    ready = json.loads(child.stdout.readline())
    pid = ready['discovery']['process']['pid']
    require(ready['phase'] == 'ready' and pid not in (1, child.pid) and os.getsid(pid) == pid
            and namespace('pid', pid) == pidns, 'daemon did not detach within the job')
    send(channel, 'ready', pid, ready['discovery']['process']['birth'], receipt=ready, sid=pid)
    channel.close()
    while True:
        os.wait()


def generation(directory, uid, launcher):
    entry = directory.lstat()
    require(stat.S_ISDIR(entry.st_mode) and entry.st_uid == uid and stat.S_IMODE(entry.st_mode) == 0o700,
            'fixture is not an owned private directory')
    marker = directory / '.promptobus-service-fixture.json'
    with os.fdopen(os.open(marker, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)) as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == uid and stat.S_IMODE(info.st_mode) == 0o600,
                'fixture marker is not an owned private file')
        require(json.load(stream) == dict(schemaVersion=2, phase='published', directory=str(directory),
                                          dev=entry.st_dev, ino=entry.st_ino, process=launcher), 'wrong fixture generation')
    return entry.st_dev, entry.st_ino


def remove_if_terminal(admission, process, handles, directory, uid, launcher, pinned):
    if not admission.sealed or process.poll() != -signal.SIGKILL or set(handles) != {'allocated', 'init', 'ready'}:
        return False
    if not all(dead(fd, 2000) for fd in handles.values()):
        return False
    try:
        entry = os.fstat(pinned)
        if generation(directory, uid, launcher) != (entry.st_dev, entry.st_ino):
            return False
    except (OSError, Refused, ValueError):
        return False
    shutil.rmtree(directory)
    return True


def run_case(case, mount, temporary, fallback, expected, uid, gid, node, outer_pid):
    work = mount / ('w-' + case[0])
    handles = {}
    pinned = None
    admission = Admission()
    channel, worker = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    channel.settimeout(15)
    command = ['unshare', '--pid', '--fork', '--kill-child', '--mount-proc', '--propagation', 'private', '--',
               sys.executable, '-I', str(Path(__file__).resolve()), '_actor', str(worker.fileno()), str(work),
               str(temporary), str(fallback), str(uid), str(gid), node]

    def start():
        work.mkdir(mode=0o700)
        os.chown(work, uid, gid)
        return subprocess.Popen(command, pass_fds=(worker.fileno(),))

    with channel, worker:
        process = admission.launch(start)
        worker.close()
        try:
            init = receive(channel, 'init', handles)
            require(init['pid'] == 1 and init['uid'] == uid and init['ns'] != namespace('pid'), 'PID namespace not isolated')
            claim = receive(channel, 'allocated', handles)
            directory = Path(claim['directory'])
            launcher = claim['launcher']
            require(directory.parent == expected and re.fullmatch(r'pb-owned-service-[A-Za-z0-9]{6}', directory.name)
                    and launcher['pid'] == claim['pid'], 'allocator did not use the enrolled root')
            pinned = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            entry = os.fstat(pinned)
            identity = generation(directory, uid, launcher)
            require(identity == (entry.st_dev, entry.st_ino), 'could not pin the published generation')
            outside = Path(f'/proc/{outer_pid}/root') / directory.relative_to('/')
            try:
                outside.lstat()
            except FileNotFoundError:
                pass
            else:
                raise Refused('published path visible outside the private mount')
            channel.send(b'start')
            daemon = receive(channel, 'ready', handles)
            receipt = daemon['receipt']
            birth = receipt['discovery']['process']['birth']
            control = Path(receipt['control'])
            require(':' + init['ns'].split('[')[1][:-1] + ':' in birth and control.parent == directory
                    and len(os.fsencode(control)) <= 100, 'daemon identity or socket outside admitted fixture')
            emit('ready', case=case, directory=str(directory), generation=identity, launcher=launcher,
                 daemon=receipt['status']['process'], namespace=init['ns'], sid=daemon['sid'], status=receipt['status'],
                 mount_hidden=True, control=str(control), argv=command)
            admission.sealed = True
            late = expected / 'late'
            try:
                admission.launch(late.mkdir)
            except Refused:
                require(not late.exists(), 'late launch touched the root')
            else:
                raise Refused('late launch reached the path after seal')
            signal.pidfd_send_signal(handles['allocated'], signal.SIGKILL)
            require(dead(handles['allocated'], 5000) and not dead(handles['ready']) and directory.is_dir(),
                    'could not prove fixture held by the detached daemon')
            require(not remove_if_terminal(admission, process, handles, directory, uid, launcher, pinned),
                    'live daemon did not block cleanup')
            with socket.socket(socket.AF_UNIX) as peer:
                peer.settimeout(2)
                peer.connect(os.fspath(control))
            emit('held', case=case, late_refused=True, launcher_dead=True, daemon_live=True, socket_reachable=True,
                 cleanup_refused=True)
            signal.pidfd_send_signal(handles['init'], signal.SIGKILL)
            status = process.wait(timeout=10)
            require(status == -signal.SIGKILL and all(dead(fd, 2000) for fd in handles.values()), 'namespace exit not proved')
            incomplete = {key: fd for key, fd in handles.items() if key != 'ready'}
            require(not remove_if_terminal(admission, process, incomplete, directory, uid, launcher, pinned)
                    and generation(directory, uid, launcher) == identity, 'unknown daemon lifetime did not retain the published home')
            foreign = expected / 'foreign'
            foreign.mkdir(mode=0o700)
            os.chown(foreign, uid, gid)
            foreign_marker = foreign / '.promptobus-service-fixture.json'
            shutil.copyfile(directory / foreign_marker.name, foreign_marker)
            foreign_marker.chmod(0o600)
            os.chown(foreign_marker, uid, gid)
            require(not remove_if_terminal(admission, process, handles, foreign, uid, launcher, pinned)
                    and foreign_marker.is_file(), 'copied marker did not retain the foreign generation')
            emit('held-unproven', case=case, unknown=str(directory), foreign=str(foreign))
            require(remove_if_terminal(admission, process, handles, directory, uid, launcher, pinned),
                    'published fixture generation was not confirmed; no removal authorized')
            require(not directory.exists(), 'fixture removal not observed')
            emit('removed', case=case, generation=identity, namespace_exit=status, terminal=sorted(handles))
        finally:
            if process.poll() is None:
                if 'init' in handles and not dead(handles['init']):
                    signal.pidfd_send_signal(handles['init'], signal.SIGKILL)
                else:
                    process.kill()
                process.wait(timeout=5)
            for fd in handles.values():
                os.close(fd)
            if pinned is not None:
                os.close(pinned)


def verify_work(work):
    require(work.parent == Path('/') and re.fullmatch(r'pb-contained-[A-Za-z0-9-]{1,14}', work.name)
            and work.resolve(strict=True) == work and not any(work.iterdir())
            and work.stat().st_uid == 0 and stat.S_IMODE(work.stat().st_mode) == 0o711, 'use an empty private job root, mode 0711')


def directory_identity(directory):
    entry = directory.lstat()
    require(stat.S_ISDIR(entry.st_mode), 'outer job path is no longer a directory')
    return entry.st_dev, entry.st_ino


def main():
    require(sys.platform == 'linux' and os.geteuid() == 0 and hasattr(os, 'pidfd_open')
            and hasattr(signal, 'pidfd_send_signal'), 'requires privileged disposable Linux with pidfd support')
    if sys.argv[1:2] == ['_actor']:
        fd, work, temporary, fallback, uid, gid, node = sys.argv[2:]
        actor(int(fd), Path(work), temporary, fallback, int(uid), int(gid), node)
        return 1
    if sys.argv[1:2] == ['_mount']:
        work, uid, gid, node, outer_pid = sys.argv[2:]
        verify_work(Path(work))
        require(namespace('mnt') != namespace('mnt', int(outer_pid)), 'mount namespace not isolated')
        scope = Path(tempfile.mkdtemp(prefix='r-', dir=work))
        scope.chmod(0o711)
        mount = scope / 'm'
        mount.mkdir()
        outer = [(mount, directory_identity(mount)), (scope, directory_identity(scope))]
        emit('scope', directory=str(scope), mountpoint=str(mount))
        subprocess.run(['mount', '-t', 'tmpfs', '-o', 'mode=0755,nosuid,nodev,noexec,size=16m', 'tmpfs', mount], check=True)
        short, fallback, long = mount / 's', mount / 'f', mount / ('l' * 110)
        for root in (short, fallback, long):
            root.mkdir(mode=0o700)
            os.chown(root, int(uid), int(gid))
        for case, temporary, expected in [('short', short, short), ('fallback', long, fallback)]:
            run_case(case, mount, temporary, fallback, expected, int(uid), int(gid), node, int(outer_pid))
        subprocess.run(['umount', mount], check=True)
        require(all(directory_identity(directory) == identity for directory, identity in outer), 'outer job generation changed')
        for directory, _ in outer:
            directory.rmdir()
        emit('scope-removed', directory=str(scope), mountpoint=str(mount))
        emit('summary', passed=2)
        return 0
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--disposable-linux', action='store_true', required=True)
    parser.add_argument('--work', type=Path, required=True)
    parser.add_argument('--uid', type=int, required=True)
    parser.add_argument('--gid', type=int, required=True)
    args = parser.parse_args()
    work = args.work
    verify_work(work)
    node = shutil.which('node')
    require(node and args.uid > 0 and args.gid > 0, 'requires built fixtures, Node, and a dedicated non-root UID/GID')
    command = ['unshare', '--mount', '--propagation', 'private', '--', sys.executable, '-I', str(Path(__file__).resolve()),
               '_mount', str(work), str(args.uid), str(args.gid), str(Path(node).resolve()), str(os.getpid())]
    emit('command', argv=command)
    status = subprocess.call(command)
    return 1 if status < 0 else status


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (Refused, OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(f'✖ contained service job: {error}', file=sys.stderr)
        sys.exit(1)

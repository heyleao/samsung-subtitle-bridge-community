#!/usr/bin/env python3
"""Local, operator-run setup for the Community self-hosted service."""
import argparse
import contextlib
import fcntl
import hashlib
import html
import ipaddress
import json
import os
from pathlib import Path
import platform
import re
import secrets
import shutil
import socket
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parent
PROJECT = 'samsung-subtitles-community'
CONTAINER = 'samsung-subtitle-bridge-hosted'
PRIVATE = ROOT / 'private'
STATE = PRIVATE / 'setup-state.json'
CONFIG = PRIVATE / 'hosted.json'
INVITE = PRIVATE / 'hosted-invite'
PORT = 17020


class SetupError(Exception):
    pass


def require(value, message):
    if not value:
        raise SetupError(message)


def command(args, *, show=False, check=True, env=None):
    result = subprocess.run(args, cwd=ROOT, env=env, text=True,
                            stdout=None if show else subprocess.PIPE,
                            stderr=None if show else subprocess.PIPE)
    if check and result.returncode:
        raise SetupError(f'{args[0]} failed; no secrets or raw diagnostics were printed.')
    return result


def docker(*args):
    return command(['docker', *args]).stdout.strip()


def compose(image, *args, show=False):
    env = {**os.environ, 'SSB_HOSTED_IMAGE': image}
    return command(['docker', 'compose', '--project-name', PROJECT, '-f',
                    str(ROOT / 'compose.hosted.yaml'), *args], show=show, env=env)


def normalize_arch(value):
    arch = {'aarch64': 'arm64', 'arm64': 'arm64', 'x86_64': 'amd64', 'amd64': 'amd64'}.get(value)
    require(arch, 'Only Linux ARM64 and x86-64 (AMD64) are accepted. 32-bit x86/ARM are unsupported.')
    return arch


def domain_name(value):
    require(isinstance(value, str) and len(value) <= 253 and '.' in value,
            'Provide a DNS hostname, not a URL or IP address.')
    value = value.lower()
    require(all(re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', label)
                for label in value.split('.')), 'Invalid DNS hostname.')
    try:
        ipaddress.ip_address(value)
    except ValueError:
        return value
    raise SetupError('Use a DNS hostname with trusted HTTPS, not an IP address.')


def protected(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and not info.st_mode & 0o077,
            f'Unsafe permissions, link or file type: {path.name}')
    return info


def read_private(path):
    protected(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd) as source:
        return source.read()


def write_private(path, text, uid=0):
    require(not path.is_symlink(), f'Refusing symlink: {path.name}')
    if path.exists():
        protected(path)
    temporary = path.with_name(path.name + '.setup-' + secrets.token_hex(6))
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'w') as target:
            target.write(text)
            target.flush()
            os.fsync(target.fileno())
            os.fchown(target.fileno(), uid, uid)
        protected(temporary)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def save_state(value):
    write_private(STATE, json.dumps(value, indent=2) + '\n')


def load_state():
    value = json.loads(read_private(STATE))
    require(value.get('schema') == 1 and value.get('project') == PROJECT,
            'Unknown installation state; refusing to change it.')
    return value


@contextlib.contextmanager
def mutation_lock():
    path = ROOT / '.setup.lock'
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        protected(path)
        require(os.fstat(fd).st_uid == 0, 'Setup lock must be owned by root.')
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SetupError('Another setup/backup is running. Retry later; do not remove its lock.') from None
        yield
    finally:
        os.close(fd)


def inspect_container():
    result = command(['docker', 'inspect', CONTAINER], check=False)
    if result.returncode:
        return None
    value = json.loads(result.stdout)[0]
    require(value['Config'].get('Labels', {}).get('com.docker.compose.project') == PROJECT,
            'An existing container belongs to another installation. Nothing was changed.')
    return value


def preflight():
    require(platform.system() == 'Linux', 'Run this installer on a Linux server.')
    for program in ['docker']:
        require(shutil.which(program), f'Missing prerequisite: {program}. Install it through your OS first.')
    endpoint = os.environ.get('DOCKER_HOST') or docker('context', 'inspect', '--format',
                                                     '{{(index .Endpoints "docker").Host}}')
    require(endpoint.startswith('unix://'), 'Remote Docker contexts are unsupported: bind mounts must be local.')
    info = json.loads(docker('info', '--format', '{{json .}}'))
    require(info['OSType'] == 'linux', 'The Docker daemon must run Linux containers.')
    arch = normalize_arch(info['Architecture'])
    require(arch == normalize_arch(platform.machine()), 'Host and Docker architecture differ; emulation is not qualified.')
    docker('compose', 'version')
    return arch


def directory(path, uid):
    require(not path.is_symlink(), f'Refusing directory symlink: {path.name}')
    path.mkdir(mode=0o700, exist_ok=True)
    require(path.is_dir(), f'Expected directory: {path.name}')
    os.chmod(path, 0o700)
    os.chown(path, uid, uid)
    require(stat.S_IMODE(path.stat().st_mode) == 0o700 and path.stat().st_uid == uid,
            'Storage must enforce Unix ownership and permissions; do not use FAT/exFAT or permissive NTFS mounts.')


def network_available():
    document = json.loads(compose('samsung-subtitle-bridge:hosted-local', 'config', '--format', 'json').stdout)
    subnet = ipaddress.ip_network(document['networks']['hosted']['ipam']['config'][0]['subnet'])
    require(subnet.version == 4 and subnet.is_private, 'The configured Docker network must be private IPv4.')
    ids = docker('network', 'ls', '--format', '{{.ID}}').splitlines()
    if ids:
        for network in json.loads(docker('network', 'inspect', *ids)):
            if (network.get('Labels') or {}).get('com.docker.compose.project') == PROJECT:
                continue
            for config in (network.get('IPAM') or {}).get('Config') or []:
                if config.get('Subnet'):
                    existing = ipaddress.ip_network(config['Subnet'], strict=False)
                    require(existing.version != 4 or not subnet.overlaps(existing),
                            'Docker network conflict. Review compose.hosted.yaml before installing.')
    return str(next(subnet.hosts()))


def wait_healthy(image):
    for _ in range(90):
        value = inspect_container()
        if value and value['State']['Running'] and value['State'].get('Health', {}).get('Status') == 'healthy':
            require(value['Image'] == image, 'The running image is not the image just built.')
            return
        if value and not value['State']['Running']:
            break
        time.sleep(2)
    raise SetupError('Service did not become healthy. Files and image were preserved; inspect locally before retrying.')


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise SetupError('Redirect refused.')


def local_request(path, body=None, invite=None):
    headers = {'Content-Type': 'application/json'}
    if invite:
        headers['x-install-key'] = invite
    request = urllib.request.Request(f'http://127.0.0.1:{PORT}' + path,
                                     data=None if body is None else json.dumps(body).encode(), headers=headers)
    with urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect()).open(request, timeout=10) as response:
        data = response.read(1024 * 1024 + 1)
        require(len(data) <= 1024 * 1024, 'HTTP response exceeds the setup budget.')
        return json.loads(data)


def create_installation(language):
    require(re.fullmatch(r'[a-z]{3}', language), 'Use a three-letter language code, such as por or eng.')
    marker, running = load_state(), inspect_container()
    require(marker.get('installed') and running and running['Image'] == marker['image']
            and running['State']['Running'] and running['State'].get('Health', {}).get('Status') == 'healthy',
            'The managed image must be healthy before creating an installation.')
    require(running['HostConfig']['PortBindings'] == {'7019/tcp': [{'HostIp': '127.0.0.1', 'HostPort': str(PORT)}]},
            'Unexpected local port binding; invitation was not sent.')
    config = json.loads(read_private(CONFIG))
    data = local_request('/installations', {'languages': [language]}, read_private(INVITE).strip())
    url = urllib.parse.urlsplit(data.get('manifestUrl', ''))
    require(url.scheme == 'https' and url.netloc == urllib.parse.urlsplit(config['publicBaseUrl']).netloc
            and not url.query and not url.fragment and re.fullmatch(r'/[a-f0-9]{64}/manifest.json', url.path),
            'Unexpected installation URL; it was not printed.')
    directory(PRIVATE / 'installations', 0)
    identifier = time.strftime('%Y%m%d-%H%M%S', time.gmtime()) + '-' + secrets.token_hex(3)
    location = PRIVATE / 'installations' / identifier
    write_private(location.with_suffix('.json'), json.dumps(data, indent=2) + '\n')
    install = 'stremio:' + data['manifestUrl'].split(':', 1)[1]
    page = '<!doctype html><meta charset="utf-8"><title>Community installation</title><a href="' + html.escape(install, quote=True) + '">Install in Stremio</a>'
    write_private(location.with_suffix('.html'), page)
    print(f'Private installation page: {location.with_suffix(".html")}')
    print('Open it privately on the computer running Stremio, then synchronize the TV. Do not publish it.')


def check_https():
    marker = load_state()
    base = 'https://' + domain_name(marker['domain'])
    installations = PRIVATE / 'installations'
    require(installations.is_dir() and not installations.is_symlink(), 'No private installation was created yet.')
    files = sorted(installations.glob('*.json'))
    require(files, 'No private installation was created yet.')
    data = json.loads(read_private(files[-1]))
    url = urllib.parse.urlsplit(data.get('manifestUrl', ''))
    require(url.scheme == 'https' and url.netloc == urllib.parse.urlsplit(base).netloc
            and not url.username and not url.password and not url.query and not url.fragment
            and re.fullmatch(r'/[a-f0-9]{64}/manifest.json', url.path), 'Unexpected private installation origin.')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    for path in ['/health.json', '/configure', '/configure.js']:
        try:
            with opener.open(base + path, timeout=15) as response:
                status = response.status
        except urllib.error.HTTPError as error:
            status = error.code
            error.close()
        require(status == 404, 'Private administration/metrics are publicly reachable or the proxy is not ready. Review HTTPS routes.')
    with opener.open(data['manifestUrl'], timeout=15) as response:
        body = response.read(65537)
        require(response.status == 200 and len(body) <= 65536, 'Private manifest HTTPS check failed.')
        require(json.loads(body).get('id') == 'org.covil.samsung-subtitle-bridge.hosted', 'Unexpected HTTPS manifest.')
    print('HTTPS certificate and private manifest verified; administration/metrics stay hidden. TV rendering was not tested.')


def install(args, arch):
    require(args.accept_experimental, 'Read SECURITY.md, then pass --accept-experimental. Public signup stays disabled.')
    existing = inspect_container()
    if STATE.exists():
        current = load_state()
        if current.get('installed'):
            require(existing and existing['Image'] == current['image'], 'Installation/image mismatch; use the recovery guide.')
            require(not args.domain or domain_name(args.domain) == current['domain'], 'Domain changes require a reviewed migration.')
            print('Already installed. Configuration and keys were preserved. Use status or the update guide.')
            return
    else:
        require(not existing and not any(p.exists() or p.is_symlink() for p in
                                        [CONFIG, INVITE, ROOT / 'hosted-state', ROOT / 'hosted-pieces']),
                'Existing manual data found. Use a fresh checkout; no data was overwritten.')
        domain = domain_name(args.domain or (input('HTTPS hostname: ').strip() if sys.stdin.isatty() else ''))
        require(shutil.disk_usage(ROOT).free >= 8 * 1024 ** 3, 'Allow at least 8 GiB free for build and runtime data.')
        gateway = network_available()
        with socket.socket() as probe:
            try:
                probe.bind(('127.0.0.1', PORT))
            except OSError:
                raise SetupError('Local port 17020 is occupied. Nothing was stopped.') from None
        directory(PRIVATE, 0)
        current = {'schema': 1, 'project': PROJECT, 'domain': domain, 'architecture': arch, 'installed': False}
        save_state(current)
        config = json.loads((ROOT / 'config.hosted.example.json').read_text())
        config.update(publicBaseUrl='https://' + domain, token=secrets.token_hex(32), allowedClients=['127.0.0.1', gateway])
        write_private(CONFIG, json.dumps(config, indent=2) + '\n', 1000)
        write_private(INVITE, secrets.token_hex(32) + '\n', 1000)
    require(CONFIG.exists() and INVITE.exists(), 'Incomplete setup found; do not regenerate keys. Review private files first.')
    read_private(CONFIG)
    read_private(INVITE)
    for name in ['hosted-state', 'hosted-pieces']:
        directory(ROOT / name, 1000)
    print('[1/3] Building the native engine and addon. This can take several minutes.')
    tag = 'samsung-subtitles-community:setup-' + secrets.token_hex(6)
    compose(tag, 'build', '--build-arg', 'CARGO_BUILD_JOBS=1', 'hosted', show=True)
    image = json.loads(docker('image', 'inspect', tag))[0]
    require(normalize_arch(image['Architecture']) == arch, 'Built image has the wrong architecture.')
    current.update(image=image['Id'], imageTag=tag)
    save_state(current)
    print('[2/3] Starting only the Community service on loopback.')
    compose(tag, 'up', '-d', '--no-deps', '--no-build', 'hosted', show=True)
    print('[3/3] Checking the running image and health.')
    wait_healthy(image['Id'])
    current['installed'] = True
    save_state(current)
    create_installation(args.language)
    print('Local service is ready. Configure trusted HTTPS using docs/HOSTED.md before installing on the TV.')
    print('No DNS, firewall, reverse proxy, existing service or public signup was changed.')


def backup(args):
    require(args.recipient and Path(args.recipient).is_file(), 'Provide --recipient with an age recipients/public-key file.')
    for program in ['age', 'tar']:
        require(shutil.which(program), f'Missing prerequisite: {program}.')
    state = load_state()
    running = inspect_container()
    require(state.get('installed') and running and running['State']['Running'], 'Expected managed service is not running.')
    health = local_request('/health.json')
    require(not health['queue']['active'] and not health['queue']['queued'], 'Work is active; retry backup after it finishes.')
    target = Path(args.backup_directory).expanduser().absolute() if args.backup_directory else ROOT.parent / 'ssb-community-backups'
    require(not target.is_symlink(), 'Refusing backup directory symlink.')
    require(target != ROOT and ROOT not in target.parents, 'Keep encrypted backups outside the source/data directory.')
    target.mkdir(mode=0o700, exist_ok=True)
    identifier = time.strftime('%Y%m%d-%H%M%S', time.gmtime()) + '-' + secrets.token_hex(3)
    output = target / (identifier + '.tar.gz.age')
    image_tag = 'samsung-subtitles-community:rollback-' + identifier.lower()
    docker('image', 'tag', running['Image'], image_tag)
    compose(state['imageTag'], 'stop', 'hosted')
    try:
        fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'wb') as encrypted:
            archive = subprocess.Popen(['tar', '-czf', '-', '--', 'private', 'hosted-state', 'compose.hosted.yaml'],
                                       cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            try:
                result = subprocess.run(['age', '--encrypt', '-R', str(Path(args.recipient).resolve())],
                                        stdin=archive.stdout, stdout=encrypted, stderr=subprocess.PIPE)
                archive.stdout.close()
                require(archive.wait() == 0 and result.returncode == 0, 'Encrypted backup failed; partial file retained for review.')
            finally:
                if archive.poll() is None:
                    archive.terminate()
                    archive.wait()
    finally:
        compose(state['imageTag'], 'start', 'hosted')
        wait_healthy(running['Image'])
    with output.open('rb') as source:
        checksum = hashlib.file_digest(source, 'sha256').hexdigest()
    metadata = {'image': running['Image'], 'rollbackImage': image_tag,
                'sha256': checksum,
                'archive': output.name, 'restoreVerified': False}
    with output.with_suffix(output.suffix + '.json').open('x') as record:
        json.dump(metadata, record, indent=2)
        record.write('\n')
    print(f'Encrypted backup: {output}')
    print('Test decryption and isolated restoration before upgrading; see the recovery guide. No old images were removed.')


def adopt_image(args):
    require(args.accept_reviewed_image, 'Validate the manual update and compatible data first, then pass --accept-reviewed-image.')
    marker, running = load_state(), inspect_container()
    require(marker.get('installed') and running and running['State']['Running']
            and running['State'].get('Health', {}).get('Status') == 'healthy', 'Managed service must be healthy.')
    expected = {'/data': ROOT / 'hosted-state', '/torrent-cache': ROOT / 'hosted-pieces',
                '/run/secrets/hosted_config.json': CONFIG, '/run/secrets/hosted_invite': INVITE}
    mounts = {mount['Destination']: Path(mount['Source']) for mount in running['Mounts'] if mount['Type'] == 'bind'}
    require(all(mounts.get(target) == path for target, path in expected.items()), 'Unexpected state/configuration mounts.')
    require(running['HostConfig']['ReadonlyRootfs'] and running['Config']['User'] == '1000:1000', 'Unexpected process permissions.')
    marker.update(image=running['Image'], imageTag=running['Image'])
    save_state(marker)
    print('Reviewed running image recorded. No service, key or application data was changed.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', nargs='?', choices=['check', 'install', 'status', 'check-https', 'create-installation', 'backup', 'adopt-image'], default='check')
    parser.add_argument('--domain', help='DNS hostname for trusted HTTPS; no scheme or path')
    parser.add_argument('--language', default='por', help='Three-letter subtitle preference; default por')
    parser.add_argument('--accept-experimental', action='store_true', help='Acknowledge the security policy, maintenance warnings and limited-beta operating scope')
    parser.add_argument('--recipient', help='Existing age recipients/public-key file for encrypted backup')
    parser.add_argument('--backup-directory', help='External directory for encrypted backups, including non-Unix storage')
    parser.add_argument('--accept-reviewed-image', action='store_true', help='Record a manually reviewed healthy update with compatible data')
    args = parser.parse_args()
    require(sys.version_info >= (3, 11), 'Python 3.11 or newer is required.')
    if args.action not in ['check', 'status']:
        require(os.geteuid() == 0, 'Run this action with sudo after reviewing the script. Do not send passwords to anyone.')
    arch = preflight()
    if args.action == 'check':
        print(f'Prerequisites OK: linux/{arch}, local Docker Engine and Compose. No files or services changed.')
    elif args.action == 'status':
        value = inspect_container()
        print(json.dumps({'installed': bool(value), 'architecture': arch,
                          'running': bool(value and value['State']['Running']),
                          'health': value['State'].get('Health', {}).get('Status') if value else None}))
    else:
        with mutation_lock():
            if args.action == 'install':
                install(args, arch)
            elif args.action == 'create-installation':
                require(load_state().get('installed'), 'Run install first.')
                create_installation(args.language)
            elif args.action == 'check-https':
                check_https()
            elif args.action == 'adopt-image':
                adopt_image(args)
            else:
                backup(args)


if __name__ == '__main__':
    try:
        main()
    except (SetupError, OSError, ValueError, KeyError, urllib.error.URLError):
        # Never include request objects, private configuration or installation URLs in diagnostics.
        error = sys.exc_info()[1]
        print(str(error) if isinstance(error, SetupError) else 'Setup failed. Private data was preserved; inspect locally.', file=sys.stderr)
        sys.exit(1)

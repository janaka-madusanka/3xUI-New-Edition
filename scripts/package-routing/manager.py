#!/usr/bin/python3
"""Root-owned, narrowly scoped Nginx routing manager. Never executes request text."""
import contextlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
try:
    import fcntl
except ImportError:
    fcntl = None
MARKER = '# managed-by: 3x-ui-package-routing v1\n'
class RoutingError(Exception):
    pass

def validate_route(row):
    if not isinstance(row, dict) or set(row) != {'inboundId', 'publicPort', 'internalPort', 'transport', 'names'}:
        raise RoutingError('Invalid route fields.')
    for key, lo, hi in [('inboundId', 1, 2147483647), ('publicPort', 1, 65535), ('internalPort', 1024, 65535)]:
        if type(row[key]) is not int or not lo <= row[key] <= hi:
            raise RoutingError('Invalid route number.')
    if row['publicPort'] in (22, 53, 111) or row['publicPort'] == row['internalPort']:
        raise RoutingError('Reserved or conflicting port.')
    if row['transport'] not in ('tcp', 'xhttp') or not isinstance(row['names'], list) or not 1 <= len(row['names']) <= 20:
        raise RoutingError('Invalid transport or routing names.')
    for name in row['names']:
        if not isinstance(name, str) or len(name) > 253 or not all(re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', part) for part in name.split('.')):
            raise RoutingError('Invalid routing hostname.')
    return dict(row, names=sorted(set(row['names'])))

def render(rows):
    routes, listeners, internals = {}, {}, set()
    for row in rows:
        row = validate_route(row)
        p, mode = row['publicPort'], row['transport']
        if p in listeners and listeners[p] != mode:
            raise RoutingError('TLS and HTTP listeners cannot share a port.')
        listeners[p] = mode
        internals.add(row['internalPort'])
        for name in row['names']:
            key = (p, name)
            if key in routes and routes[key] != row['internalPort']:
                raise RoutingError('A port and SNI/Host are already assigned to another inbound.')
            routes[key] = row['internalPort']
    if internals.intersection(listeners):
        raise RoutingError('A public port conflicts with an internal listener.')
    tls = [MARKER, 'stream {', '    map "$server_port:$ssl_preread_server_name" $nexa_auto_target {', '        default "";']
    for (p, name), dest in sorted(routes.items()):
        if listeners[p] == 'tcp':
            tls.append(f'        "{p}:{name}" 127.0.0.1:{dest};')
    tls.append('    }')
    for p, mode in sorted(listeners.items()):
        if mode == 'tcp':
            tls.append(f'    server {{\n        listen {p};\n        ssl_preread on;\n        proxy_pass $nexa_auto_target;\n        proxy_connect_timeout 5s;\n        proxy_timeout 1h;\n    }}')
    tls.extend(['}', ''])
    http = [MARKER]
    for (p, name), dest in sorted(routes.items()):
        if listeners[p] == 'xhttp':
            http.append(f'server {{\n    listen {p};\n    server_name {name};\n    client_max_body_size 0;\n    location /nexa-packages {{\n        proxy_pass http://127.0.0.1:{dest};\n        proxy_http_version 1.1;\n        proxy_set_header Host $host;\n        proxy_request_buffering off;\n        proxy_buffering off;\n        proxy_read_timeout 1h;\n        proxy_send_timeout 1h;\n    }}\n}}\n')
    return '\n'.join(tls), '\n'.join(http)

class Manager:
    def __init__(self, nginx=Path('/etc/nginx'), state=Path('/var/lib/3x-ui/package-routing'), run=None):
        self.nginx, self.state = Path(nginx), Path(state)
        self.stream = self.nginx / 'nexa-packages-auto.conf'
        self.http = self.nginx / 'conf.d/nexa-packages-auto.conf'
        self.manifest = self.state / 'routes.json'
        self.main = self.nginx / 'nginx.conf'
        self.run = run or self._run
    @staticmethod
    def _run(args):
        try:
            result = subprocess.run(args, capture_output=True, timeout=20, check=False)
            if result.returncode:
                raise RoutingError('Nginx validation/reload failed; inspect server logs.')
            return result.stdout.decode(errors='replace')
        except (OSError, subprocess.TimeoutExpired) as e:
            raise RoutingError('Nginx/systemctl unavailable or timed out.') from e
    def _write(self, path, content, mode=0o644):
        if path.is_symlink() or path.parent.is_symlink():
            raise RoutingError('Refusing a symlink configuration path.')
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, temporary = tempfile.mkstemp(prefix='.xui-routing-', dir=path.parent)
        try:
            with os.fdopen(fd, 'wb') as handle:
                handle.write(content.encode() if isinstance(content, str) else content)
                handle.flush(); os.fsync(handle.fileno())
            os.chmod(temporary, mode); os.replace(temporary, path)
        finally:
            if os.path.exists(temporary): os.unlink(temporary)
    def configured(self):
        include = 'include /etc/nginx/nexa-packages-auto.conf;'
        return self.stream.exists() and self.http.exists() and self.main.exists() and include in self.main.read_text() and all(p.read_text().startswith(MARKER) for p in (self.stream, self.http))
    @contextlib.contextmanager
    def lock(self):
        self.state.mkdir(parents=True, exist_ok=True, mode=0o700)
        with (self.state / 'lock').open('a') as handle:
            if fcntl: fcntl.flock(handle, fcntl.LOCK_EX)
            try: yield
            finally:
                if fcntl: fcntl.flock(handle, fcntl.LOCK_UN)
    def bootstrap(self):
        with self.lock():
            if self.configured(): return {'configured': True}
            # Refuse to overwrite/adopt arbitrary hand-written routing automatically.
            current = self.run(['/usr/sbin/nginx', '-T']) or ''
            if re.search(r'\bstream\s*\{', current):
                raise RoutingError('Existing stream routing detected. One-time migration is required; no files were changed.')
            if self.stream.exists() or self.http.exists() or self.manifest.exists():
                raise RoutingError('Existing manager files require review; no files were overwritten.')
            original = self.main.read_bytes()
            if 'include /etc/nginx/conf.d/*.conf;' not in original.decode():
                raise RoutingError('Expected http conf.d include is missing; manual setup is required.')
            stream, http = render([])
            backup = self.state / ('nginx.conf.before-init-' + str(time.time_ns()))
            backup.write_bytes(original)
            try:
                self._write(self.stream, stream); self._write(self.http, http)
                self._write(self.main, original + b'\ninclude /etc/nginx/nexa-packages-auto.conf;\n')
                self.run(['/usr/sbin/nginx', '-t']); self.run(['/usr/bin/systemctl', 'reload', 'nginx'])
            except Exception as error:
                self._write(self.main, original)
                for path in (self.stream, self.http):
                    if path.exists(): path.unlink()
                try:
                    self.run(['/usr/sbin/nginx', '-t']); self.run(['/usr/bin/systemctl', 'reload', 'nginx'])
                except Exception: raise RoutingError('Setup rollback reload failed; configuration files were restored.') from error
                raise RoutingError('Setup failed; original Nginx configuration restored.') from error
            return {'configured': True}
    def preflight(self, incoming):
        public = {r['publicPort'] for r in incoming}
        sockets = self.run(['/usr/bin/ss', '-H', '-lntp']) or ''
        for line in sockets.splitlines():
            parts = line.split()
            if len(parts) >= 5:
                match = re.search(r':(\d+)$', parts[3])
                if match and int(match[1]) in public and '"nginx"' not in line:
                    raise RoutingError('A public port is occupied by a non-Nginx listener. Migrate that service first.')
        output = self.run(['/usr/sbin/nginx', '-T']) or ''
        source = ''
        for line in output.splitlines():
            header = re.match(r'# configuration file (.*):$', line)
            if header: source = header[1]; continue
            if source in (str(self.stream), str(self.http)): continue
            if re.search(r'\blisten\s+(?:\[[^]]+\]:|[\d.]+:)?(' + '|'.join(str(p) for p in public) + r')(?=[\s;])', line.split('#',1)[0]):
                raise RoutingError('A selected port belongs to an unmanaged Nginx listener. Merge it during one-time setup; existing routes were not changed.')
    def apply(self, payload):
        with self.lock():
            if not self.configured():
                raise RoutingError('One-time routing helper setup is required. Existing manual routes must be migrated before automatic mode.')
            owner = payload.get('owner')
            if type(owner) is not int or owner < 1 or not isinstance(payload.get('routes'), list) or not 1 <= len(payload['routes']) <= 500:
                raise RoutingError('Invalid routing request.')
            incoming = [validate_route(r) for r in payload['routes']]
            self.preflight(incoming)
            if len({r['inboundId'] for r in incoming}) != len(incoming):
                raise RoutingError('Duplicate inbound IDs.')
            owners = json.loads(self.manifest.read_text()) if self.manifest.exists() else {}
            previous = owners.get(str(owner), {})
            for row in incoming: previous[str(row['inboundId'])] = row
            owners[str(owner)] = previous
            stream, http = render([row for group in owners.values() for row in group.values()])
            contents = {self.stream: stream, self.http: http, self.manifest: json.dumps(owners, sort_keys=True, indent=2)}
            old = {p: p.read_bytes() if p.exists() else None for p in contents}
            backup = self.state / 'backups' / str(time.time_ns())
            backup.mkdir(parents=True, mode=0o700)
            for index, (path, data) in enumerate(old.items()):
                if data is not None: (backup / str(index)).write_bytes(data)
            try:
                for path, content in contents.items(): self._write(path, content, 0o600 if path == self.manifest else 0o644)
                self.run(['/usr/sbin/nginx', '-t'])
                self.run(['/usr/bin/systemctl', 'reload', 'nginx'])
            except Exception as error:
                for path, data in old.items():
                    if data is None:
                        if path.exists(): path.unlink()
                    else: self._write(path, data, 0o600 if path == self.manifest else 0o644)
                try:
                    self.run(['/usr/sbin/nginx', '-t'])
                    self.run(['/usr/bin/systemctl', 'reload', 'nginx'])
                except Exception:
                    raise RoutingError('Apply failed and rollback reload failed. Files were restored; inspect Nginx before enabling clients.') from error
                raise RoutingError('Apply failed. Previous routing files restored and reloaded.') from error
            return {'applied': True, 'routes': len(incoming)}

def security_group_state(groups, port):
    restricted = False
    for group in groups:
        for rule in group.get('IpPermissions', []):
            proto = rule.get('IpProtocol')
            if proto != '-1' and (proto not in ('tcp', '6') or not rule.get('FromPort', 65536) <= port <= rule.get('ToPort', -1)):
                continue
            ranges = rule.get('IpRanges', [])
            if any(r.get('CidrIp') == '0.0.0.0/0' for r in ranges): return 'allowed'
            if ranges or rule.get('Ipv6Ranges') or rule.get('UserIdGroupPairs') or rule.get('PrefixListIds'): restricted = True
    return 'restricted' if restricted else 'blocked'


def check_port(port):
    import urllib.request
    if type(port) is not int or not 1 <= port <= 65535: raise RoutingError('Invalid port.')
    result = {'securityGroup':'unknown','listener':False,'message':'AWS permission check unavailable. Attach a read-only instance role and install AWS CLI.'}
    sockets = subprocess.run(['/usr/bin/ss','-H','-lnt'],capture_output=True,text=True,timeout=5,check=True).stdout
    result['listener'] = any(len(parts := line.split()) >= 4 and re.search(r':'+str(port)+r'$', parts[3]) for line in sockets.splitlines())
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        request = urllib.request.Request('http://169.254.169.254/latest/api/token',method='PUT',headers={'X-aws-ec2-metadata-token-ttl-seconds':'60'})
        with opener.open(request,timeout=2) as response: token = response.read(4096).decode()
        request = urllib.request.Request('http://169.254.169.254/latest/dynamic/instance-identity/document',headers={'X-aws-ec2-metadata-token':token})
        with opener.open(request,timeout=2) as response: identity = json.loads(response.read(16384))
        region, instance = identity['region'], identity['instanceId']
        if not re.fullmatch(r'[a-z]{2}-[a-z-]+-\d',region) or not re.fullmatch(r'i-[a-f0-9]+',instance): return result
        cli = next((p for p in ['/usr/bin/aws','/usr/local/bin/aws'] if Path(p).is_file()),None)
        if cli is None: return result
        def describe(*args):
            output = subprocess.run([cli,'ec2',*args,'--region',region,'--output','json','--no-cli-pager'],capture_output=True,text=True,timeout=12,check=True)
            return json.loads(output.stdout)
        data = describe('describe-instances','--instance-ids',instance)
        interfaces = data['Reservations'][0]['Instances'][0]['NetworkInterfaces']
        primary = next(n for n in interfaces if n['Attachment']['DeviceIndex']==0)
        ids = [g['GroupId'] for g in primary['Groups']]
        groups = describe('describe-security-groups','--group-ids',*ids)['SecurityGroups']
        state = security_group_state(groups,port)
        result['securityGroup']=state
        result['message']={
          'allowed':'AWS security groups allow public IPv4 TCP access. NACLs, OS firewall and end-to-end connectivity still require testing.',
          'restricted':'AWS rules restrict access to selected sources. Public IPv4 access is not enabled.',
          'blocked':'AWS security groups have no matching public TCP permission. Add an inbound rule, then Retry.'
        }[state]
    except Exception:
        pass  # Do not expose metadata, credentials, tokens or CLI stderr.
    return result

def main():
    try:
        if sys.platform != 'linux' or os.geteuid() != 0: raise RoutingError('The routing helper requires Linux and root service privileges.')
        manager = Manager()
        if sys.argv[1:] == ['--status']:
            result = {'configured': manager.configured()}
        elif sys.argv[1:] == ['--check-port']:
            raw = sys.stdin.buffer.read(4097)
            if len(raw)>4096: raise RoutingError('Request too large.')
            result = check_port(json.loads(raw).get('port'))
        elif sys.argv[1:] == ['--init']:
            result = manager.bootstrap()
        elif not sys.argv[1:]:
            raw = sys.stdin.buffer.read(1024 * 1024 + 1)
            if len(raw) > 1024 * 1024: raise RoutingError('Routing request is too large.')
            result = manager.apply(json.loads(raw))
        else: raise RoutingError('Unsupported helper arguments.')
        print(json.dumps({'success': True, 'obj': result}))
    except Exception as error:
        print(json.dumps({'success': False, 'msg': str(error) if isinstance(error, RoutingError) else 'Routing helper failed; inspect server configuration.'}))
        return 1
    return 0
if __name__ == '__main__': sys.exit(main())

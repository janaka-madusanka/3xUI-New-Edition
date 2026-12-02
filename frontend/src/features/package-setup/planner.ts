import { coerceInboundJsonField } from '@/models/dbinbound';
import type { DBInboundInit } from '@/models/dbinbound';
import { PACKAGE_PRESETS, type PackagePreset } from './catalog';
export type ExistingInbound = DBInboundInit & { id: number; port: number };
export interface SetupOptions {
  selected: string[];
  address: string;
  verifyName: string;
  startPort: number;
  portOverrides: Record<number, number>;
  panelPort: number;
  allowXhttp: boolean;
  presets?: PackagePreset[];
  registerProfiles?: boolean;
}
export interface PackageRoute {
  tag: string;
  packages: PackagePreset[];
  names: string[];
  transport: 'tcp' | 'xhttp';
  publicPort: number;
  internalPort: number;
  existingId?: number;
}
export interface PackagePlan {
  routes: PackageRoute[];
  options: SetupOptions;
  warnings: string[];
}
export function validHostname(value: string): boolean {
  return (
    value.length <= 253 &&
    value.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  );
}
function port(value: number) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}
export function buildPackagePlan(options: SetupOptions, inbounds: ExistingInbound[]): PackagePlan {
  if (!validHostname(options.address) || /^(localhost|127\.|0\.)/i.test(options.address))
    throw new Error('Enter a public server hostname or IPv4 address without a port or URL.');
  if (!port(options.startPort) || options.startPort < 1024)
    throw new Error('Internal port range must start between 1024 and 65535.');
  const selected = (options.presets ?? PACKAGE_PRESETS).filter((p) =>
    options.selected.includes(p.id),
  );
  if (!selected.length || selected.length !== new Set(options.selected).size)
    throw new Error('Select valid package presets.');
  if (selected.some((p) => p.transport === 'tcp') && !validHostname(options.verifyName))
    throw new Error('Enter the hostname covered by your TLS certificate.');
  if (selected.some((p) => p.transport === 'xhttp') && !options.allowXhttp)
    throw new Error('Confirm the separate plain-HTTP XHTTP setup before selecting it.');
  const groups: PackageRoute[] = [];
  for (const preset of selected) {
    const publicPort = options.portOverrides[preset.port] ?? preset.port;
    if (!port(publicPort)) throw new Error('Public ports must be between 1 and 65535.');
    if (publicPort === options.panelPort)
      throw new Error(
        `Public port ${publicPort} is used by this panel. Move the panel or choose a different public test port first.`,
      );
    const matching = groups.filter(
      (g) =>
        g.publicPort === publicPort &&
        g.transport === preset.transport &&
        g.names.some((n) => preset.names.includes(n)),
    );
    const group = matching[0] ?? {
      tag: '',
      packages: [],
      names: [],
      transport: preset.transport,
      publicPort,
      internalPort: 0,
    };
    if (!matching.length) groups.push(group);
    for (const other of matching.slice(1)) {
      group.packages.push(...other.packages);
      group.names.push(...other.names);
      groups.splice(groups.indexOf(other), 1);
    }
    group.packages.push(preset);
    group.names = [...new Set([...group.names, ...preset.names])];
  }
  const used = new Set(inbounds.filter((i) => !i.nodeId).map((i) => i.port));
  for (const g of groups) used.add(g.publicPort);
  used.add(options.panelPort);
  let next = options.startPort;
  const warnings = [
    'Presets are connection hints from the supplied PDF. Carrier compatibility, billing and package activation must be tested independently.',
    'Only local-panel inbounds are created. Existing inbounds and clients are never moved or overwritten.',
  ];
  for (const g of groups) {
    if (
      groups.some(
        (other) =>
          other !== g && other.publicPort === g.publicPort && other.transport !== g.transport,
      )
    )
      throw new Error(
        `Port ${g.publicPort} cannot be shared by TLS and plain HTTP in this wizard.`,
      );
    g.tag = `nexa-pkg-${g.publicPort}-${g.transport}-${g.names[0].replaceAll('.', '-')}`;
    const existing = inbounds.find((i) => !i.nodeId && i.tag === g.tag);
    if (existing) {
      const stream = coerceInboundJsonField(existing.streamSettings);
      const tls = coerceInboundJsonField(stream.tlsSettings);
      const http = coerceInboundJsonField(stream.xhttpSettings);
      if (
        existing.listen !== '127.0.0.1' ||
        existing.protocol !== 'vless' ||
        !['tcp', 'raw', 'xhttp'].includes(String(stream.network)) ||
        (g.transport === 'tcp'
          ? stream.security !== 'tls' ||
            tls.serverName !== g.names[0] ||
            !['tcp', 'raw'].includes(String(stream.network))
          : stream.network !== 'xhttp' ||
            stream.security !== 'none' ||
            http.host !== g.names[0] ||
            http.path !== '/nexa-packages')
      )
        throw new Error(
          `Managed inbound ${existing.id} was modified. Review it before retrying; it will not be overwritten.`,
        );
      if (groups.some((other) => other.publicPort === existing.port))
        throw new Error('An existing internal port conflicts with a selected public port.');
      g.internalPort = existing.port;
      g.existingId = existing.id;
    } else {
      while (used.has(next) && next <= 65535) next++;
      if (next > 65535) throw new Error('Not enough free internal ports in this range.');
      g.internalPort = next;
      used.add(next++);
    }
    if (g.packages.length > 1)
      warnings.push(
        `${g.packages.map((p) => p.name).join(', ')} share one inbound: the public port and routing names overlap. Clients can still have individual quotas and expiry.`,
      );
    if (
      inbounds.some(
        (i) =>
          !i.nodeId && i.port === g.publicPort && !['127.0.0.1', '::1'].includes(i.listen ?? ''),
      )
    )
      warnings.push(
        `Port ${g.publicPort} is already used by an inbound. Keep it running; migrate it and merge its routes before applying Nginx changes.`,
      );
  }
  return {
    routes: groups,
    options: {
      ...options,
      selected: [...options.selected],
      portOverrides: { ...options.portOverrides },
    },
    warnings,
  };
}
export function buildInboundPayload(
  route: PackageRoute,
  options: SetupOptions,
  template?: ExistingInbound,
) {
  const tls = coerceInboundJsonField(coerceInboundJsonField(template?.streamSettings).tlsSettings);
  const certificates = tls.certificates;
  if (
    route.transport === 'tcp' &&
    (!Array.isArray(certificates) ||
      !certificates.some(
        (c) =>
          c &&
          typeof c === 'object' &&
          typeof c.certificateFile === 'string' &&
          c.certificateFile &&
          typeof c.keyFile === 'string' &&
          c.keyFile &&
          (!c.usage || c.usage === 'encipherment'),
      ))
  )
    throw new Error(
      'Select a TLS inbound with a file-backed server certificate. Certificate files must cover the verification hostname.',
    );
  const xhttp = coerceInboundJsonField(template?.streamSettings);
  const xhttpProtocol = coerceInboundJsonField(template?.settings);
  if (
    route.transport === 'xhttp' &&
    (template?.protocol !== 'vless' ||
      xhttp.network !== 'xhttp' ||
      xhttp.security !== 'none' ||
      typeof xhttpProtocol.decryption !== 'string' ||
      xhttpProtocol.decryption === 'none' ||
      typeof xhttpProtocol.encryption !== 'string' ||
      xhttpProtocol.encryption === 'none' ||
      !xhttpProtocol.decryption ||
      !xhttpProtocol.encryption)
  ) {
    throw new Error(
      'XHTTP requires a prepared local VLESS/XHTTP template with native VLESS encryption and no TLS. The PDF does not supply these keys.',
    );
  }
  const externalProxy = [
    {
      forceTls: route.transport === 'tcp' ? 'tls' : 'none',
      dest: options.address,
      port: route.publicPort,
      remark: '',
      ...(route.transport === 'tcp'
        ? {
            sni: route.names[0],
            fingerprint: 'chrome',
            alpn: ['h2', 'http/1.1'],
            verifyPeerCertByName: options.verifyName,
            allowInsecure: false,
          }
        : {}),
    },
  ];
  const stream =
    route.transport === 'tcp'
      ? {
          network: 'tcp',
          security: 'tls',
          tcpSettings: { header: { type: 'none' } },
          tlsSettings: {
            certificates: structuredClone(
              (certificates as Record<string, unknown>[]).filter(
                (c) => c.certificateFile && c.keyFile && (!c.usage || c.usage === 'encipherment'),
              ),
            ),
            serverName: route.names[0],
            rejectUnknownSni: false,
            minVersion: '1.2',
            maxVersion: '1.3',
            alpn: ['h2', 'http/1.1'],
            fingerprint: 'chrome',
            allowInsecure: false,
            verifyPeerCertByName: options.verifyName,
          },
          externalProxy,
        }
      : {
          network: 'xhttp',
          security: 'none',
          xhttpSettings: { host: route.names[0], path: '/nexa-packages', mode: 'packet-up' },
          externalProxy,
        };
  return {
    up: 0,
    down: 0,
    total: 0,
    remark: route.packages
      .map((p) => p.name)
      .join(' / ')
      .slice(0, 256),
    enable: false,
    expiryTime: 0,
    listen: '127.0.0.1',
    port: route.internalPort,
    protocol: 'vless',
    settings: JSON.stringify({
      clients: [],
      decryption: route.transport === 'tcp' ? 'none' : xhttpProtocol.decryption,
      encryption: route.transport === 'tcp' ? 'none' : xhttpProtocol.encryption,
    }),
    streamSettings: JSON.stringify(stream),
    sniffing: JSON.stringify({ enabled: false }),
    tag: route.tag,
    shareAddrStrategy: 'custom',
    shareAddr: options.address,
    trafficReset: 'never',
    subSortIndex: 1,
    excludeFromSub: false,
    disableFlow: true,
  };
}
export function buildHostPayload(route: PackageRoute, options: SetupOptions, inboundId: number) {
  return {
    inboundIds: [inboundId],
    hosts: [options.address],
    remark: route.packages
      .map((p) => p.name)
      .join(' / ')
      .slice(0, 256),
    port: route.publicPort,
    security: route.transport === 'tcp' ? 'tls' : 'none',
    sni: route.transport === 'tcp' ? route.names[0] : '',
    snis: [],
    hostHeader: route.transport === 'xhttp' ? route.names[0] : '',
    path: route.transport === 'xhttp' ? '/nexa-packages' : '',
    alpn: route.transport === 'tcp' ? ['h2', 'http/1.1'] : [],
    fingerprint: 'chrome',
    verifyPeerCertByName: route.transport === 'tcp' ? options.verifyName : '',
    allowInsecure: false,
    tags: ['NEXA_PACKAGE'],
    isDisabled: false,
    excludeFromSubTypes: [],
  };
}
// No root shell execution, certificate material or credentials in the exported routing files.
export function nginxFiles(plan: PackagePlan) {
  const tlsPorts = [
    ...new Set(plan.routes.filter((r) => r.transport === 'tcp').map((r) => r.publicPort)),
  ];
  const stream = tlsPorts.length
    ? [
        'stream {',
        "    log_format nexa_packages '$remote_addr port=$server_port name=$ssl_preread_server_name upstream=$upstream_addr status=$status';",
        '    access_log /var/log/nginx/nexa-packages.log nexa_packages;',
        '    map "$server_port:$ssl_preread_server_name" $nexa_package_target {',
        '        default "";',
        ...plan.routes
          .filter((r) => r.transport === 'tcp')
          .flatMap((r) =>
            r.names.map((n) => `        "${r.publicPort}:${n}" 127.0.0.1:${r.internalPort};`),
          ),
        '    }',
        ...tlsPorts.map(
          (p) =>
            `    server {\n        listen ${p};\n        ssl_preread on;\n        proxy_pass $nexa_package_target;\n        proxy_connect_timeout 5s;\n        proxy_timeout 1h;\n    }`,
        ),
        '}',
        '',
      ].join('\n')
    : '';
  const http = plan.routes
    .filter((r) => r.transport === 'xhttp')
    .map(
      (r) =>
        `server {\n    listen ${r.publicPort};\n    server_name ${r.names.join(' ')};\n    client_max_body_size 0;\n    location /nexa-packages {\n        proxy_pass http://127.0.0.1:${r.internalPort};\n        proxy_http_version 1.1;\n        proxy_set_header Host $host;\n        proxy_request_buffering off;\n        proxy_buffering off;\n        proxy_read_timeout 1h;\n        proxy_send_timeout 1h;\n    }\n}\n`,
    )
    .join('\n');
  return { stream, http };
}

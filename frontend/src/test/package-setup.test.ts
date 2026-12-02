import { describe, expect, it } from 'vitest';
import { genInboundLinks } from '@/lib/xray/inbound-link';
import { inboundFromDb } from '@/lib/xray/inbound-from-db';
import { PACKAGE_PRESETS } from '@/features/package-setup/catalog';
import {
  buildPackagePlan,
  buildInboundPayload,
  buildHostPayload,
  nginxFiles,
  type ExistingInbound,
  type SetupOptions,
} from '@/features/package-setup/planner';
import {
  createPackageInbounds,
  type SetupApi,
  type SetupResult,
} from '@/features/package-setup/runner';
const options = (overrides: Partial<SetupOptions> = {}): SetupOptions => ({
  selected: PACKAGE_PRESETS.map((p) => p.id),
  address: 'vpn.example.com',
  verifyName: 'vpn.example.com',
  startPort: 10443,
  portOverrides: {},
  panelPort: 9090,
  allowXhttp: true,
  ...overrides,
});
const template: ExistingInbound = {
  id: 1,
  port: 443,
  protocol: 'vless',
  streamSettings: {
    network: 'tcp',
    security: 'tls',
    tlsSettings: {
      certificates: [
        {
          certificateFile: '/root/cert/fullchain.pem',
          keyFile: '/root/cert/privkey.pem',
          usage: 'encipherment',
        },
      ],
      allowInsecure: true,
      echServerKeys: 'do-not-copy',
      pinnedPeerCertSha256: ['do-not-copy'],
    },
  },
  settings: { clients: [{ id: 'secret-client', email: 'private' }] },
};
function plan() {
  return buildPackagePlan(options({ selected: ['slt-zoom'] }), []);
}
describe('PDF package preset routing', () => {
  it('selects the agreed eleven 443 packages and keeps Airtel YouTube on 2053', () => {
    const selected = PACKAGE_PRESETS.filter((p) => p.port === 443);
    expect(selected).toHaveLength(11);
    expect(selected.some((p) => p.id === 'airtel-youtube')).toBe(false);
    expect(PACKAGE_PRESETS.find((p) => p.id === 'airtel-youtube')).toMatchObject({
      port: 2053,
      names: ['m.youtube.com'],
    });
    const opts = options({ selected: selected.map((p) => p.id), startPort: 12001 });
    const first = buildPackagePlan(
      options({
        selected: ['dialog-zoom-724', 'dialog-zoom-298', 'dialog-zoom-224', 'slt-zoom'],
        startPort: 12001,
      }),
      [],
    );
    const existing = first.routes.map((route, i) => ({
      ...buildInboundPayload(route, first.options, template),
      id: i + 2,
    }));
    const result = buildPackagePlan(opts, existing);
    expect(result.routes).toHaveLength(8);
    expect(result.routes.filter((r) => r.existingId).map((r) => r.internalPort)).toEqual([
      12001, 12002,
    ]);
    expect(new Set(result.routes.map((r) => r.internalPort)).size).toBe(8);
  });

  it('covers the reconciled catalog and merges overlapping routing names', () => {
    const result = buildPackagePlan(options(), []);
    expect(PACKAGE_PRESETS).toHaveLength(17);
    expect(result.routes).toHaveLength(12);
    expect(result.routes.find((r) => r.names.includes('aka.ms'))?.packages).toHaveLength(3);
    expect(result.routes.find((r) => r.names.includes('support.zoom.us'))?.packages).toHaveLength(
      3,
    );
    expect(result.routes.find((r) => r.names.includes('web.whatsapp.com'))?.packages).toHaveLength(
      2,
    );
    expect(result.routes.find((r) => r.names.includes('fast.com'))?.names).toContain('netflix.com');
    expect(new Set(result.routes.map((r) => r.internalPort)).size).toBe(12);
  });
  it('allocates around existing inbound, public and panel ports without modifying existing rows', () => {
    const existing = [{ id: 1, port: 10443, listen: '127.0.0.1' }];
    const copy = structuredClone(existing);
    const result = buildPackagePlan(
      options({ startPort: 10443, panelPort: 10444, portOverrides: { 443: 10445 } }),
      existing,
    );
    expect(result.routes.every((r) => r.internalPort >= 10446)).toBe(true);
    expect(existing).toEqual(copy);
  });
  it('rejects panel conflicts, missing XHTTP opt-in, invalid hosts and exhausted port ranges', () => {
    expect(() => buildPackagePlan(options({ panelPort: 8080 }), [])).toThrow('used by this panel');
    expect(() => buildPackagePlan(options({ allowXhttp: false }), [])).toThrow('XHTTP');
    expect(() => buildPackagePlan(options({ address: 'evil;\nlisten 22' }), [])).toThrow(
      'hostname',
    );
    expect(() => buildPackagePlan(options({ startPort: 65535 }), [])).toThrow('Not enough');
    expect(() => buildPackagePlan(options({ portOverrides: { 80: 443 } }), [])).toThrow(
      'TLS and plain HTTP',
    );
  });
  it('creates disabled localhost drafts with no clients and secure public share endpoints', () => {
    const route = plan().routes[0];
    const payload = buildInboundPayload(route, options(), template);
    expect(payload.enable).toBe(false);
    expect(payload.listen).toBe('127.0.0.1');
    expect(JSON.parse(payload.settings).clients).toEqual([]);
    const stream = JSON.parse(payload.streamSettings);
    expect(stream.externalProxy[0]).toMatchObject({
      forceTls: 'tls',
      dest: 'vpn.example.com',
      port: 443,
      sni: 'zoom.us',
      allowInsecure: false,
      verifyPeerCertByName: 'vpn.example.com',
    });
    expect(stream.tlsSettings.echServerKeys).toBeUndefined();
    expect(JSON.stringify(payload)).not.toContain('secret-client');
    expect(JSON.stringify(payload)).not.toContain('do-not-copy');
    expect(buildHostPayload(route, options(), 10)).toMatchObject({
      inboundIds: [10],
      hosts: ['vpn.example.com'],
      port: 443,
      allowInsecure: false,
    });
  });
  it('generates share/QR content with the public port, routing SNI and certificate verification name', () => {
    const payload = buildInboundPayload(plan().routes[0], options(), template);
    payload.settings = JSON.stringify({
      clients: [{ id: '00000000-0000-4000-8000-000000000001', email: 'client', enable: true }],
      decryption: 'none',
      encryption: 'none',
    });
    const raw = genInboundLinks({
      inbound: inboundFromDb(payload),
      fallbackHostname: '127.0.0.1',
      remark: payload.remark,
    });
    const url = new URL(raw);
    expect(url.hostname).toBe('vpn.example.com');
    expect(url.port).toBe('443');
    expect(url.searchParams.get('sni')).toBe('zoom.us');
    expect(url.searchParams.get('vcn')).toBe('vpn.example.com');
    expect(url.searchParams.get('allowInsecure')).not.toBe('1');
    expect(raw).not.toContain('10443');
  });
  it('reuses only unchanged local managed inbounds and rejects manually modified listeners', () => {
    const route = plan().routes[0];
    const payload = { ...buildInboundPayload(route, options(), template), id: 10 };
    expect(buildPackagePlan(plan().options, [payload]).routes[0].existingId).toBe(10);
    expect(() => buildPackagePlan(plan().options, [{ ...payload, listen: '0.0.0.0' }])).toThrow(
      'modified',
    );
    expect(() => buildPackagePlan(plan().options, [{ ...payload, port: 443 }])).toThrow(
      'conflicts',
    );
  });
  it('exports port+SNI TLS routing separately from plain HTTP XHTTP, with no credentials', () => {
    const files = nginxFiles(buildPackagePlan(options(), []));
    expect(files.stream).toContain('"443:zoom.us"');
    expect(files.stream).toContain('"2096:news.zoom.us"');
    expect(files.stream).toContain('"8080:support.zoom.us"');
    expect(files.stream).not.toContain('wom.co');
    expect(files.http).toContain('listen 80');
    expect(files.http).toContain('server_name wom.co');
    expect(files.http).toContain('proxy_request_buffering off');
    expect(JSON.stringify(files)).not.toMatch(/privkey|secret-client/);
  });
  it('requires file-backed TLS certificate templates but permits explicit plain HTTP XHTTP', () => {
    expect(() => buildInboundPayload(plan().routes[0], options())).toThrow('certificate');
    const route = buildPackagePlan(options({ selected: ['dialog-social-xhttp'] }), []).routes[0];
    expect(() => buildInboundPayload(route, options())).toThrow('prepared local');
    const xhttpTemplate: ExistingInbound = {
      id: 2,
      port: 10080,
      protocol: 'vless',
      settings: {
        clients: [{ id: 'secret-client' }],
        encryption: 'native-public-test-key',
        decryption: 'native-private-test-key',
      },
      streamSettings: { network: 'xhttp', security: 'none' },
    };
    const payload = buildInboundPayload(route, options(), xhttpTemplate);
    expect(JSON.parse(payload.settings)).toEqual({
      clients: [],
      encryption: 'native-public-test-key',
      decryption: 'native-private-test-key',
    });
    expect(JSON.parse(payload.streamSettings)).toMatchObject({
      network: 'xhttp',
      security: 'none',
      xhttpSettings: { host: 'wom.co', path: '/nexa-packages', mode: 'packet-up' },
    });
  });
});
describe('resumable draft setup', () => {
  function fake() {
    const rows: ExistingInbound[] = [];
    const hosts: ReturnType<typeof buildHostPayload>[] = [];
    let failHost = false,
      posts = 0;
    const api: SetupApi = {
      async get<T>(url: string) {
        const obj = url.endsWith('/hosts/list')
          ? hosts
          : rows.find((r) => url.endsWith('/' + r.id));
        return { success: true, msg: '', obj: obj as T };
      },
      async post<T>(url: string, body: unknown) {
        posts++;
        if (url.endsWith('/inbounds/add')) {
          const row = { ...(body as ExistingInbound), id: rows.length + 10 };
          rows.push(row);
          return { success: true, msg: '', obj: row as T };
        }
        if (failHost) return { success: false, msg: 'Host write failed', obj: null };
        hosts.push(body as ReturnType<typeof buildHostPayload>);
        return { success: true, msg: '', obj: null };
      },
    };
    return {
      api,
      rows,
      hosts,
      setFail: (v: boolean) => {
        failHost = v;
      },
      writes: () => posts,
    };
  }
  it('resumes after a host write failure without duplicating or deleting the saved inbound', async () => {
    const f = fake();
    f.setFail(true);
    const results: SetupResult[] = [];
    expect(await createPackageInbounds(f.api, plan(), template, (r) => results.push(r))).toBe(
      false,
    );
    expect(results[0]).toMatchObject({ state: 'error', inboundId: 10 });
    expect(f.rows).toHaveLength(1);
    f.setFail(false);
    const resume = buildPackagePlan(plan().options, f.rows);
    expect(await createPackageInbounds(f.api, resume, template, () => {})).toBe(true);
    expect(f.rows).toHaveLength(1);
    expect(f.hosts).toHaveLength(1);
    const writes = f.writes();
    expect(await createPackageInbounds(f.api, resume, template, () => {})).toBe(true);
    expect(f.writes()).toBe(writes);
  });
  it('resumes with the port-qualified address returned by the Hosts API without duplicate writes', async () => {
    const f = fake();
    expect(await createPackageInbounds(f.api, plan(), template, () => {})).toBe(true);
    for (const host of f.hosts) host.hosts = host.hosts.map((address) => `${address}:${host.port}`);
    const writes = f.writes();
    expect(
      await createPackageInbounds(
        f.api,
        buildPackagePlan(plan().options, f.rows),
        template,
        () => {},
      ),
    ).toBe(true);
    expect(f.writes()).toBe(writes);
  });
  it('rejects a conflicting port embedded in an existing Host address', async () => {
    const f = fake();
    await createPackageInbounds(f.api, plan(), template, () => {});
    f.hosts[0].hosts = ['vpn.example.com:8443'];
    const writes = f.writes();
    expect(
      await createPackageInbounds(
        f.api,
        buildPackagePlan(plan().options, f.rows),
        template,
        () => {},
      ),
    ).toBe(false);
    expect(f.writes()).toBe(writes);
  });
  it('validates the whole batch before writing and stops on conflicting existing Host rules', async () => {
    const f = fake();
    await expect(createPackageInbounds(f.api, plan(), undefined, () => {})).rejects.toThrow(
      'certificate',
    );
    expect(f.writes()).toBe(0);
    await createPackageInbounds(f.api, plan(), template, () => {});
    f.hosts[0].port = 8443;
    expect(
      await createPackageInbounds(
        f.api,
        buildPackagePlan(plan().options, f.rows),
        template,
        () => {},
      ),
    ).toBe(false);
    expect(f.rows).toHaveLength(1);
  });
});

describe('custom named packages', () => {
  it('shares a physical route for name-only variants and separates different SNIs', () => {
    const presets = [
      {
        id: 'a',
        name: 'Fiber A',
        network: 'Custom',
        port: 8443,
        names: ['zoom.us'],
        transport: 'tcp' as const,
      },
      {
        id: 'b',
        name: 'Fiber B',
        network: 'Custom',
        port: 8443,
        names: ['zoom.us'],
        transport: 'tcp' as const,
      },
      {
        id: 'c',
        name: 'Other',
        network: 'Custom',
        port: 8443,
        names: ['aka.ms'],
        transport: 'tcp' as const,
      },
    ];
    const result = buildPackagePlan(options({ presets, selected: ['a', 'b', 'c'] }), []);
    expect(result.routes).toHaveLength(2);
    expect(
      result.routes.find((r) => r.names.includes('zoom.us'))?.packages.map((p) => p.name),
    ).toEqual(['Fiber A', 'Fiber B']);
    const row = { ...buildInboundPayload(result.routes[0], result.options, template), id: 20 };
    const next = buildPackagePlan(options({ presets: [presets[1]], selected: ['b'] }), [row]);
    expect(next.routes[0].existingId).toBe(20);
  });
  it('registers separate package records against one inbound after saving endpoints', async () => {
    const presets = [
      {
        id: 'a',
        name: 'A',
        network: 'Custom',
        port: 8443,
        names: ['zoom.us'],
        transport: 'tcp' as const,
      },
      {
        id: 'b',
        name: 'B',
        network: 'Custom',
        port: 8443,
        names: ['zoom.us'],
        transport: 'tcp' as const,
      },
    ];
    const result = buildPackagePlan(
      options({ presets, selected: ['a', 'b'], registerProfiles: true }),
      [],
    );
    const calls: { url: string; body: unknown }[] = [];
    const api: SetupApi = {
      get: async <T>() => ({ success: true, msg: '', obj: [] as T }),
      post: async <T>(url: string, body: unknown) => {
        calls.push({ url, body });
        return {
          success: true,
          msg: '',
          obj: (url.endsWith('/inbounds/add')
            ? { id: 20 }
            : url.endsWith('/packagePorts/add')
              ? { id: 3 }
              : null) as T,
        };
      },
    };
    expect(await createPackageInbounds(api, result, template, () => {})).toBe(true);
    expect(calls.filter((c) => c.url.endsWith('/inbounds/add'))).toHaveLength(1);
    expect(calls.filter((c) => c.url.endsWith('/packageProfiles/add')).map((c) => c.body)).toEqual([
      { portId: 3, inboundId: 20, name: 'A', sni: 'zoom.us' },
      { portId: 3, inboundId: 20, name: 'B', sni: 'zoom.us' },
    ]);
  });
});

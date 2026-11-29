import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Button,
  Checkbox,
  Form,
  Input,
  InputNumber,
  Modal,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import { DownloadOutlined, ReloadOutlined } from '@ant-design/icons';
import { HttpUtil } from '@/utils';
import { keys } from '@/api/queryKeys';
import { coerceInboundJsonField } from '@/models/dbinbound';
import { PACKAGE_PRESETS, type PackagePreset } from './catalog';
import {
  buildPackagePlan,
  nginxFiles,
  type ExistingInbound,
  type PackagePlan,
  type SetupOptions,
} from './planner';
import { createPackageInbounds, type SetupApi, type SetupResult } from './runner';
import './package-setup.css';
const api: SetupApi = {
  get: <T,>(url: string) => HttpUtil.get<T>(url, undefined, { silent: true }),
  post: <T,>(url: string, body: unknown) =>
    HttpUtil.post<T>(url, body, { silent: true, headers: { 'Content-Type': 'application/json' } }),
};
function download(name: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export default function PackageSetupModal({
  open,
  onClose,
  onSaved,
  presets = PACKAGE_PRESETS,
  registerProfiles = false,
}: {
  open: boolean;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
  presets?: PackagePreset[];
  registerProfiles?: boolean;
}) {
  const queryClient = useQueryClient();
  const [options, setOptions] = useState<SetupOptions>({
    selected: presets.filter((p) => p.transport === 'tcp').map((p) => p.id),
    address: window.location.hostname,
    verifyName: window.location.hostname,
    startPort: 10443,
    portOverrides: {},
    panelPort: Number(window.location.port || (window.location.protocol === 'https:' ? 443 : 80)),
    allowXhttp: false,
    presets,
    registerProfiles,
  });
  const [inbounds, setInbounds] = useState<ExistingInbound[]>([]);
  const [templateId, setTemplateId] = useState<number>();
  const [xhttpTemplateId, setXhttpTemplateId] = useState<number>();
  const [plan, setPlan] = useState<PackagePlan | null>(null);
  const [results, setResults] = useState<SetupResult[]>([]);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(open);
  const [error, setError] = useState('');
  const [ack, setAck] = useState(false);
  const [activated, setActivated] = useState(false);
  const locked = useRef(false);
  async function load() {
    setLoading(true);
    setError('');
    try {
      const response = await api.get<ExistingInbound[]>('/panel/api/inbounds/list');
      if (!response.success || !Array.isArray(response.obj))
        throw new Error('Unable to load inbounds. No changes were made.');
      setInbounds(response.obj);
      return response.obj;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load inbounds.');
      return null;
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    if (!open) return;
    let active = true;
    void api
      .get<ExistingInbound[]>('/panel/api/inbounds/list')
      .then((response) => {
        if (!active) return;
        if (!response.success || !Array.isArray(response.obj)) {
          setError('Unable to load inbounds. No changes were made.');
        } else {
          setInbounds(response.obj);
          setAck(false);
        }
        setLoading(false);
      })
      .catch(() => {
        if (active) {
          setError('Unable to load inbounds.');
          setLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [open]);
  function change(patch: Partial<SetupOptions>) {
    setOptions((previous) => ({ ...previous, ...patch }));
    setPlan(null);
    setAck(false);
  }
  async function preview() {
    if (locked.current) return;
    setError('');
    setResults([]);
    setActivated(false);
    setAck(false);
    const rows = await load();
    if (!rows) return;
    try {
      setPlan(buildPackagePlan(options, rows));
    } catch (e) {
      setPlan(null);
      setError(e instanceof Error ? e.message : 'Invalid setup.');
    }
  }
  async function create() {
    if (!plan || locked.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    setResults([]);
    try {
      // Fetch source certificate settings immediately before creating the draft batch.
      let template: ExistingInbound | undefined;
      if (plan.routes.some((r) => r.transport === 'tcp')) {
        if (!templateId)
          throw new Error('Select an existing local TLS inbound as the certificate template.');
        const response = await api.get<ExistingInbound>(`/panel/api/inbounds/get/${templateId}`);
        if (!response.success || !response.obj || response.obj.nodeId)
          throw new Error('Certificate template is unavailable or belongs to another node.');
        template = response.obj;
      }
      let xhttpTemplate: ExistingInbound | undefined;
      if (plan.routes.some((r) => r.transport === 'xhttp')) {
        if (!xhttpTemplateId)
          throw new Error('Select a prepared local VLESS-encrypted XHTTP template first.');
        const response = await api.get<ExistingInbound>(
          `/panel/api/inbounds/get/${xhttpTemplateId}`,
        );
        if (!response.success || !response.obj || response.obj.nodeId)
          throw new Error('XHTTP template is unavailable or belongs to another node.');
        xhttpTemplate = response.obj;
      }
      await createPackageInbounds(
        api,
        plan,
        template,
        (result) => setResults((previous) => [...previous, result]),
        xhttpTemplate,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Creation failed.');
    } finally {
      try {
        await queryClient.invalidateQueries({ queryKey: keys.hosts.root() });
        await onSaved();
      } catch {
        setError(
          'Changes were saved, but refreshing the list failed. Refresh the plan before continuing.',
        );
      } finally {
        setBusy(false);
        locked.current = false;
      }
    }
  }
  async function activate(automatic = false) {
    if ((!ack && !automatic) || !ready || locked.current || !plan) return;
    locked.current = true;
    setBusy(true);
    setError('');
    try {
      if (automatic) {
        const response = await HttpUtil.post<{ applied: boolean }>(
          '/panel/api/inbounds/packageRouting/apply',
          {
            routes: plan.routes.map((route) => ({
              inboundId: results.find((result) => result.tag === route.tag)?.inboundId,
              publicPort: route.publicPort,
              transport: route.transport,
              names: route.names,
            })),
          },
          { silent: true, headers: { 'Content-Type': 'application/json' }, timeout: 155000 },
        );
        if (!response.success || response.obj?.applied !== true)
          throw new Error(
            response.msg ||
              'Automatic routing failed. Inbounds remain disabled; existing routing was preserved.',
          );
      }
      for (const result of results) {
        const response = await api.post(`/panel/api/inbounds/setEnable/${result.inboundId}`, {
          enable: true,
        });
        if (!response.success)
          throw new Error(
            `Could not enable inbound ${result.inboundId}. Some earlier inbounds may already be enabled. Retry is safe.`,
          );
      }
      setActivated(true);
      await onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Activation failed.');
    } finally {
      setBusy(false);
      locked.current = false;
    }
  }
  const templates = inbounds.filter(
    (i) =>
      !i.nodeId &&
      i.protocol === 'vless' &&
      coerceInboundJsonField(i.streamSettings).security === 'tls',
  );
  const ready = Boolean(
    plan && results.length === plan.routes.length && results.every((r) => r.state === 'ready'),
  );
  const frozen = busy || results.length > 0;
  const files = plan ? nginxFiles(plan) : null;
  function instructions() {
    if (!plan) return '';
    return `PACKAGE ROUTING SETUP\n\n1. Back up the panel database and existing Nginx configuration. The wizard saves DISABLED inbounds with no clients; existing clients are not changed.\n2. Confirm the selected public ports are free or deliberately migrated. Check: sudo ss -lntp\n   Panel, subscription, SSH and existing proxy listeners may use these ports. A browser behind a reverse proxy cannot reveal the panel's real listening port.\n3. Install nginx and libnginx-mod-stream if needed.\n4. nexa-packages-stream.conf belongs at Nginx main (top-level) context, NOT inside http/conf.d. Only ONE stream block is allowed. If a stream router already exists, MERGE the new port+SNI map entries and listeners into it; retain all existing routes. Do not include a second stream block or duplicate public listeners.\n5. nexa-packages-http.conf belongs inside the existing http context (e.g. /etc/nginx/conf.d/). It is for optional port-80 XHTTP Host routing. It is separate from TLS SNI routing. Merge with conflicting HTTP virtual hosts if necessary.\n6. Run sudo nginx -t. Only on success reload with sudo systemctl reload nginx. If it fails, restore the configuration backup before reloading.\n7. Allow the PUBLIC ports in AWS/firewalls; never expose the localhost internal ports.\n8. Return to the wizard, confirm routing is installed, then enable the saved inbounds and attach new clients through Clients.\n9. Import links into compatible clients and test certificate verification. verifyPeerCertByName must be supported by the client; the verification hostname must match the certificate SAN and trusted chain. Never default to AllowInsecure.\n10. Test each package against its carrier balances. This PDF does not guarantee carrier compatibility. Port overrides are test ports, not confirmed package ports.\n\nROLLBACK\nDisable ONLY the new wizard inbounds, restore the previous Nginx config, validate and reload. Keep pre-existing inbounds and client data. Do not delete the panel database. Draft inbounds can be removed manually after checking they have no attached clients.\n\nSELECTED ROUTES\n${plan.routes.map((r) => `${r.publicPort} ${r.names.join(', ')} -> 127.0.0.1:${r.internalPort} [${r.tag}]`).join('\n')}\n`;
  }
  return (
    <Modal
      open={open}
      title="Package setup"
      onCancel={() => {
        if (!busy) onClose();
      }}
      width={1080}
      footer={null}
      mask={{ closable: !busy }}
      closable={!busy}
      keyboard={!busy}
      destroyOnHidden
    >
      <div className="package-setup">
        <Typography.Paragraph>
          Select packages, review shared routes, save disabled inbounds and public share endpoints,
          then apply routing using the server helper or the exported Nginx files.
        </Typography.Paragraph>
        <Alert
          type="info"
          showIcon
          title="One public port, separate internal listeners"
          description="Packages with overlapping port/SNI combinations share an inbound. Quotas and expiry remain per client. Existing inbounds are never moved automatically. No clients or VPN credentials are created by this wizard."
        />
        {error && <Alert type="error" showIcon title={error} />}
        <Form layout="vertical" disabled={frozen || loading}>
          <div className="package-setup-grid">
            <Form.Item label="Public server hostname / IPv4" htmlFor="pkg-address">
              <Input
                id="pkg-address"
                value={options.address}
                onChange={(e) => change({ address: e.target.value.trim() })}
              />
            </Form.Item>
            <Form.Item label="Certificate verification hostname" htmlFor="pkg-verify">
              <Input
                id="pkg-verify"
                value={options.verifyName}
                onChange={(e) => change({ verifyName: e.target.value.trim() })}
              />
            </Form.Item>
            <Form.Item label="Certificate template (local TLS inbound)" htmlFor="pkg-template">
              <Select
                id="pkg-template"
                value={templateId}
                onChange={setTemplateId}
                options={templates.map((i) => ({
                  value: i.id,
                  label: `${i.remark || 'Inbound'} (#${i.id})`,
                }))}
                placeholder="Choose a known working TLS inbound"
              />
            </Form.Item>
            <Form.Item label="Internal port range starts at" htmlFor="pkg-start">
              <InputNumber
                id="pkg-start"
                min={1024}
                max={65535}
                value={options.startPort}
                onChange={(v) => change({ startPort: Number(v) })}
              />
            </Form.Item>
          </div>
          {options.allowXhttp && (
            <Form.Item label="Prepared VLESS-encrypted XHTTP template" htmlFor="pkg-xhttp-template">
              <Select
                id="pkg-xhttp-template"
                value={xhttpTemplateId}
                onChange={setXhttpTemplateId}
                placeholder="Select a local XHTTP inbound with native VLESS encryption"
                options={inbounds
                  .filter(
                    (i) =>
                      !i.nodeId &&
                      i.protocol === 'vless' &&
                      coerceInboundJsonField(i.streamSettings).network === 'xhttp' &&
                      coerceInboundJsonField(i.streamSettings).security === 'none',
                  )
                  .map((i) => ({ value: i.id, label: `${i.remark || 'Inbound'} (#${i.id})` }))}
              />
              <Typography.Paragraph type="secondary">
                The port-80 preset requires admin preparation in the PDF. Native VLESS encryption is
                required on current Xray builds; this wizard will not create an unencrypted VLESS
                listener.
              </Typography.Paragraph>
            </Form.Item>
          )}
          <Typography.Paragraph type="secondary">
            Certificate files are reused on this server only. The verification hostname must be
            covered by that certificate. Listeners bind to 127.0.0.1; clients advertise the public
            hostname and port. Used inbound ports are skipped; other system listeners must be
            checked on the server.
          </Typography.Paragraph>
          <div className="package-setup-grid package-setup-ports">
            {[...new Set(presets.map((p) => p.port))].map((p) => (
              <Form.Item key={p} label={`PDF port ${p} / public port`} htmlFor={`pkg-port-${p}`}>
                <InputNumber
                  id={`pkg-port-${p}`}
                  min={1}
                  max={65535}
                  value={options.portOverrides[p] ?? p}
                  onChange={(v) =>
                    change({ portOverrides: { ...options.portOverrides, [p]: Number(v) } })
                  }
                />
              </Form.Item>
            ))}
          </div>
          <Space wrap>
            <Button
              onClick={() =>
                change({
                  selected: presets
                    .filter((p) => p.transport === 'tcp' || options.allowXhttp)
                    .map((p) => p.id),
                })
              }
            >
              Select all supported presets
            </Button>
            <Button onClick={() => change({ selected: [] })}>Clear selection</Button>
            <Checkbox
              checked={options.allowXhttp}
              onChange={(e) =>
                change({
                  allowXhttp: e.target.checked,
                  selected: e.target.checked
                    ? [...new Set([...options.selected, 'dialog-social-xhttp'])]
                    : options.selected.filter((id) => id !== 'dialog-social-xhttp'),
                })
              }
            >
              Include experimental plain-HTTP XHTTP setup
            </Checkbox>
          </Space>
          <div className="package-setup-presets">
            {presets.map((p) => (
              <div key={p.id} className="package-setup-preset">
                <Checkbox
                  checked={options.selected.includes(p.id)}
                  disabled={p.transport === 'xhttp' && !options.allowXhttp}
                  onChange={(e) =>
                    change({
                      selected: e.target.checked
                        ? [...options.selected, p.id]
                        : options.selected.filter((id) => id !== p.id),
                    })
                  }
                >
                  <strong>{p.name}</strong>
                </Checkbox>
                <span>
                  {p.names.join(' / ')} |{' '}
                  {p.transport === 'xhttp' ? 'HTTP Host / XHTTP' : 'TLS SNI / TCP'} | PDF port{' '}
                  {p.port}
                </span>
                {p.note && <small>{p.note}</small>}
              </div>
            ))}
          </div>
        </Form>
        <Button
          icon={<ReloadOutlined aria-hidden />}
          onClick={preview}
          loading={loading}
          disabled={busy}
        >
          {results.length ? 'Refresh plan / resume partial setup' : 'Review routing plan'}
        </Button>
        {plan && (
          <>
            <Typography.Title level={5}>
              {plan.options.selected.length} packages / {plan.routes.length} shared routes
            </Typography.Title>
            <Alert
              type="warning"
              showIcon
              title="Before applying routing"
              description={
                <ul>
                  {plan.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                  <li>
                    Check ports 8080 (panel), 2096 (subscription), 80 (HTTP site) and 443 (existing
                    proxy). Nginx files are downloaded for review; this wizard never executes root
                    shell commands.
                  </li>
                </ul>
              }
            />
            <Table
              size="small"
              pagination={false}
              rowKey="tag"
              scroll={{ x: 780 }}
              dataSource={plan.routes}
              columns={[
                {
                  title: 'Packages / routing names',
                  render: (_, r) => (
                    <>
                      <strong>{r.packages.map((p) => p.name).join(' / ')}</strong>
                      <div>{r.names.join(', ')}</div>
                    </>
                  ),
                },
                { title: 'Public port', dataIndex: 'publicPort' },
                { title: 'Local port', dataIndex: 'internalPort' },
                {
                  title: 'Inbound',
                  render: (_, r) => (r.existingId ? `Reuse #${r.existingId}` : 'New (disabled)'),
                },
                {
                  title: 'Result',
                  render: (_, r) => {
                    const result = results.find((i) => i.tag === r.tag);
                    return result ? (
                      <>
                        <Tag color={result.state === 'ready' ? 'green' : 'red'}>{result.state}</Tag>
                        <small>
                          {result.inboundId ? `#${result.inboundId} ` : ''}
                          {result.message}
                        </small>
                      </>
                    ) : (
                      'Not saved'
                    );
                  },
                },
              ]}
            />
            <Space wrap>
              {files?.stream && (
                <Button
                  icon={<DownloadOutlined aria-hidden />}
                  onClick={() => download('nexa-packages-stream.conf', files.stream)}
                >
                  TLS routing config
                </Button>
              )}
              {files?.http && (
                <Button
                  icon={<DownloadOutlined aria-hidden />}
                  onClick={() => download('nexa-packages-http.conf', files.http)}
                >
                  XHTTP routing config
                </Button>
              )}
              <Button onClick={() => download('package-setup-instructions.txt', instructions())}>
                Setup & rollback instructions
              </Button>
              <Button
                onClick={() =>
                  download(
                    'package-routing-manifest.json',
                    JSON.stringify(
                      {
                        version: 1,
                        routes: plan.routes.map(({ packages, ...route }) => ({
                          ...route,
                          packages: packages.map((p) => p.id),
                        })),
                        address: plan.options.address,
                        verifyName: plan.options.verifyName,
                      },
                      null,
                      2,
                    ),
                  )
                }
              >
                Routing manifest
              </Button>
            </Space>
            <Button
              type="primary"
              loading={busy && !ready}
              disabled={busy || results.length > 0}
              onClick={create}
            >
              Save disabled inbounds & public endpoints
            </Button>
            {ready && (
              <>
                <Alert
                  type={activated ? 'success' : 'info'}
                  showIcon
                  title={
                    activated
                      ? 'Inbounds enabled. Attach clients and test each package.'
                      : 'Drafts saved. Install and validate routing before enabling.'
                  }
                />
                <Alert
                  type="info"
                  showIcon
                  title="Automatic server routing"
                  description="After the one-time Linux helper setup, this action validates Nginx, applies routing and reloads it before enabling inbounds. Existing unmanaged routes are never overwritten automatically. AWS firewall rules still need the correct public ports."
                />
                <Button
                  type="primary"
                  disabled={busy || activated}
                  loading={busy}
                  onClick={() => activate(true)}
                >
                  Apply routing & enable automatically
                </Button>
                <Typography.Text type="secondary">
                  Alternatively, use the downloaded files and manual confirmation below.
                </Typography.Text>
                <Checkbox
                  checked={ack}
                  disabled={busy || activated}
                  onChange={(e) => setAck(e.target.checked)}
                >
                  I merged existing routes, checked public port conflicts/firewalls, and Nginx
                  configuration test and reload succeeded.
                </Checkbox>
                <Button
                  type="primary"
                  disabled={!ack || busy || activated}
                  loading={busy}
                  onClick={() => activate(false)}
                >
                  Enable saved inbounds
                </Button>
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

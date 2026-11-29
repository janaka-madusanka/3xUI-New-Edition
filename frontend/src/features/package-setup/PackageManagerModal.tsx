import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Empty,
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
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { HttpUtil } from '@/utils';
import { QrPanel } from '@/pages/inbounds/qr';
import { PACKAGE_PRESETS, type PackagePreset } from './catalog';
import { validHostname } from './planner';
import PackageSetupModal from './PackageSetupModal';
import './package-setup.css';

interface PublicPort {
  id: number;
  port: number;
}
interface Profile {
  id: number;
  portId: number;
  name: string;
  sni: string;
  inboundId: number;
  clientGroup: string;
}
interface Client {
  id: number;
  email: string;
  enable: boolean;
  totalGB: number;
  expiryTime: number;
}
interface PortStatus {
  listener: boolean | null;
  securityGroup: 'allowed' | 'restricted' | 'blocked' | 'unknown';
  message: string;
}
async function get<T>(url: string): Promise<T> {
  const response = await HttpUtil.get<T>(url, undefined, { silent: true, timeout: 45000 });
  if (!response.success || response.obj == null)
    throw new Error(response.msg || 'Unable to load saved data.');
  return response.obj;
}
async function post<T>(url: string, body: unknown): Promise<T | null> {
  const response = await HttpUtil.post<T>(url, body, {
    silent: true,
    headers: { 'Content-Type': 'application/json' },
  });
  if (!response.success) throw new Error(response.msg || 'Request failed.');
  return response.obj;
}
export default function PackageManagerModal({
  open,
  onClose,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}) {
  const [ports, setPorts] = useState<PublicPort[]>([]);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [portId, setPortId] = useState<number>();
  const [newPort, setNewPort] = useState<number | null>(443);
  const [name, setName] = useState('');
  const [sni, setSni] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [setup, setSetup] = useState<PackagePreset[] | null>(null);
  const [selected, setSelected] = useState<Profile | null>(null);
  const [clients, setClients] = useState<Client[]>([]);
  const [email, setEmail] = useState('');
  const [quota, setQuota] = useState<number | null>(0);
  const [days, setDays] = useState<number | null>(30);
  const [links, setLinks] = useState<string[] | null>(null);
  const [status, setStatus] = useState<Record<number, PortStatus>>({});
  const lock = useRef(false);
  const clientRequest = useRef(0);
  const currentPort = ports.find((p) => p.id === portId);
  const portRequests = useRef<Record<number, number>>({});
  async function checkPortStatus(port: number) {
    const sequence = (portRequests.current[port] ?? 0) + 1;
    portRequests.current[port] = sequence;
    let result: PortStatus;
    try {
      result = await get<PortStatus>(`/panel/api/inbounds/packagePorts/${port}/check`);
    } catch (e) {
      result = {
        listener: null,
        securityGroup: 'unknown',
        message: e instanceof Error ? e.message : 'Port check unavailable.',
      };
    }
    if (portRequests.current[port] === sequence)
      setStatus((previous) => ({ ...previous, [port]: result }));
  }
  useEffect(() => {
    if (open && currentPort) void checkPortStatus(currentPort.port);
    // Check on selection, without polling or editing AWS rules.
  }, [open, currentPort]);

  async function refresh() {
    const [savedPorts, savedProfiles] = await Promise.all([
      get<PublicPort[]>('/panel/api/inbounds/packagePorts'),
      get<Profile[]>('/panel/api/inbounds/packageProfiles'),
    ]);
    setPorts(savedPorts);
    setProfiles(savedProfiles);
    setPortId((value) => value ?? savedPorts[0]?.id);
  }
  async function action(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed.');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  useEffect(() => {
    if (!open) return;
    let active = true;
    void Promise.all([
      get<PublicPort[]>('/panel/api/inbounds/packagePorts'),
      get<Profile[]>('/panel/api/inbounds/packageProfiles'),
    ])
      .then(([p, g]) => {
        if (active) {
          setPorts(p);
          setProfiles(g);
          setPortId((value) => value ?? p[0]?.id);
        }
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [open]);
  async function selectProfile(profile: Profile) {
    const request = ++clientRequest.current;
    setSelected(profile);
    setClients([]);
    setLinks(null);
    setError('');
    try {
      const rows = await get<Client[]>(`/panel/api/inbounds/packageProfiles/${profile.id}/clients`);
      if (request === clientRequest.current) setClients(rows);
    } catch (e) {
      if (request === clientRequest.current)
        setError(e instanceof Error ? e.message : 'Unable to load clients.');
    }
  }
  return (
    <>
      <Modal
        open={open}
        onCancel={onClose}
        footer={null}
        width={1100}
        title="Main ports & packages"
        maskClosable={!busy}
      >
        <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
          <Typography.Paragraph type="secondary">
            Create a public port, add named packages beneath it, then manage each package's clients.
            Matching port and SNI reuse one local inbound.
          </Typography.Paragraph>
          {error && (
            <Alert type="error" showIcon title={error} closable onClose={() => setError('')} />
          )}
          <Card size="small" title="1. Public / main port">
            <Space wrap>
              <Select
                aria-label="Main port"
                value={portId}
                onChange={(value) => {
                  setPortId(value);
                  setSelected(null);
                  clientRequest.current++;
                }}
                style={{ minWidth: 200 }}
                placeholder="Select a main port"
                options={ports.map((p) => ({ value: p.id, label: `TCP ${p.port}` }))}
              />
              <InputNumber
                aria-label="New main port"
                min={1}
                max={65535}
                value={newPort}
                onChange={setNewPort}
              />
              <Button
                icon={<PlusOutlined aria-hidden />}
                loading={busy}
                onClick={() =>
                  void action(async () => {
                    const row = await post<PublicPort>('/panel/api/inbounds/packagePorts/add', {
                      port: newPort,
                    });
                    await refresh();
                    if (row) setPortId(row.id);
                  })
                }
              >
                Add main port
              </Button>
              <Button
                icon={<ReloadOutlined aria-hidden />}
                disabled={!currentPort || busy}
                onClick={() =>
                  void action(async () => {
                    const port = currentPort!.port;
                    await checkPortStatus(port);
                  })
                }
              >
                Check port / Retry
              </Button>
            </Space>
            {currentPort && status[currentPort.port] && (
              <Alert
                style={{ marginTop: 16 }}
                showIcon
                type={status[currentPort.port].securityGroup === 'allowed' ? 'success' : 'warning'}
                title={`Local listener: ${status[currentPort.port].listener === null ? 'unknown' : status[currentPort.port].listener ? 'running' : 'not running'} | AWS: ${status[currentPort.port].securityGroup}`}
                description={status[currentPort.port].message}
              />
            )}
            <Typography.Paragraph type="secondary" style={{ marginTop: 12, marginBottom: 0 }}>
              AWS rules are checked separately from the local listener. Add a TCP inbound rule in
              AWS, then Retry. Internal localhost ports should stay private.
            </Typography.Paragraph>
          </Card>
          <Card
            size="small"
            title="2. Packages on this port"
            extra={
              <Button
                disabled={busy}
                onClick={() => void action(refresh)}
                icon={<ReloadOutlined aria-hidden />}
              >
                Refresh
              </Button>
            }
          >
            <Form layout="vertical">
              <div className="package-setup-grid">
                <Form.Item label="Package name" htmlFor="manager-package-name">
                  <Input
                    id="manager-package-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="SLT Router / Fiber"
                    maxLength={256}
                  />
                </Form.Item>
                <Form.Item label="TLS SNI" htmlFor="manager-package-sni">
                  <Input
                    id="manager-package-sni"
                    value={sni}
                    onChange={(e) => setSni(e.target.value)}
                    placeholder="zoom.us"
                  />
                </Form.Item>
              </div>
              <Space wrap>
                <Button
                  type="primary"
                  disabled={!currentPort || busy}
                  onClick={() => {
                    const host = sni.trim().toLowerCase();
                    if (!name.trim() || !validHostname(host)) {
                      setError('Enter a package name and valid SNI hostname.');
                      return;
                    }
                    setSetup([
                      {
                        id: 'custom',
                        name: name.trim(),
                        network: 'Custom',
                        port: currentPort!.port,
                        names: [host],
                        transport: 'tcp',
                      },
                    ]);
                  }}
                >
                  Set up package
                </Button>
                <Button
                  disabled={
                    !currentPort ||
                    busy ||
                    !PACKAGE_PRESETS.some((p) => p.port === currentPort.port)
                  }
                  onClick={() =>
                    setSetup(PACKAGE_PRESETS.filter((p) => p.port === currentPort!.port))
                  }
                >
                  Import PDF presets for this port
                </Button>
              </Space>
            </Form>
            <Table
              style={{ marginTop: 16 }}
              size="small"
              rowKey="id"
              scroll={{ x: 650 }}
              dataSource={profiles.filter((p) => p.portId === portId)}
              pagination={{ pageSize: 8 }}
              columns={[
                { title: 'Package', dataIndex: 'name' },
                { title: 'SNI', dataIndex: 'sni' },
                {
                  title: 'Transport',
                  render: (_, p: Profile) => <Tag>Shared inbound #{p.inboundId}</Tag>,
                },
                {
                  title: 'Clients',
                  render: (_, p: Profile) => (
                    <Button onClick={() => void selectProfile(p)}>Manage clients</Button>
                  ),
                },
              ]}
            />
          </Card>
          {selected && (
            <Card size="small" title={`3. ${selected.name} / clients`}>
              <Typography.Paragraph type="secondary">
                Clients added here belong only to this named package. Showing up to the latest 500
                clients; use full client management for larger lists. Quotas use bytes internally;
                enter GB below. Zero quota means unlimited.
              </Typography.Paragraph>
              <Form layout="vertical">
                <div className="package-setup-grid">
                  <Form.Item label="Unique client name / email" htmlFor="manager-client-email">
                    <Input
                      id="manager-client-email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  </Form.Item>
                  <Form.Item label="Data quota (GB)" htmlFor="manager-client-quota">
                    <InputNumber
                      id="manager-client-quota"
                      min={0}
                      max={1000000}
                      value={quota}
                      onChange={setQuota}
                    />
                  </Form.Item>
                  <Form.Item label="Validity (days; 0 = no expiry)" htmlFor="manager-client-days">
                    <InputNumber
                      id="manager-client-days"
                      min={0}
                      max={36500}
                      value={days}
                      onChange={setDays}
                    />
                  </Form.Item>
                </div>
                <Button
                  type="primary"
                  loading={busy}
                  disabled={!email.trim()}
                  onClick={() =>
                    void action(async () => {
                      await post(`/panel/api/inbounds/packageProfiles/${selected.id}/clients`, {
                        email: email.trim(),
                        totalGB: Math.round((quota ?? 0) * 1024 ** 3),
                        expiryTime: days ? Date.now() + days * 86400000 : 0,
                      });
                      setEmail('');
                      await selectProfile(selected);
                      await onSaved();
                    })
                  }
                >
                  Add client to package
                </Button>
              </Form>
              <Table
                style={{ marginTop: 16 }}
                size="small"
                rowKey="id"
                scroll={{ x: 550 }}
                dataSource={clients}
                pagination={{ pageSize: 10 }}
                columns={[
                  { title: 'Client', dataIndex: 'email' },
                  {
                    title: 'Status',
                    render: (_, c: Client) => <Tag>{c.enable ? 'Enabled' : 'Disabled'}</Tag>,
                  },
                  {
                    title: 'Link / QR',
                    render: (_, c: Client) => (
                      <Button
                        onClick={() =>
                          void action(async () =>
                            setLinks(
                              await get<string[]>(
                                `/panel/api/clients/links/${encodeURIComponent(c.email)}`,
                              ),
                            ),
                          )
                        }
                      >
                        Show link / QR
                      </Button>
                    ),
                  },
                ]}
              />
              <Typography.Link href="clients">
                Open full client management (all packages)
              </Typography.Link>
            </Card>
          )}
          {!ports.length && <Empty description="Add your first main port to start." />}
        </Space>
      </Modal>
      {setup && (
        <PackageSetupModal
          key={JSON.stringify(setup)}
          open={true}
          presets={setup}
          registerProfiles
          onClose={() => {
            setSetup(null);
            void action(refresh);
          }}
          onSaved={async () => {
            await refresh();
            if (currentPort) void checkPortStatus(currentPort.port);
            await onSaved();
          }}
        />
      )}
      <Modal
        open={links !== null}
        title="Client links / QR"
        footer={null}
        onCancel={() => setLinks(null)}
      >
        {links?.length ? (
          links.map((link) => <QrPanel key={link} value={link} />)
        ) : (
          <Empty description="No usable links. Check the package host and inbound." />
        )}
      </Modal>
    </>
  );
}

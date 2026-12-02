import { withHostPort } from '@/lib/hosts/host-port';
import { coerceInboundJsonField } from '@/models/dbinbound';
import type { HostRecord } from '@/schemas/api/host';
import {
  buildHostPayload,
  buildInboundPayload,
  type ExistingInbound,
  type PackagePlan,
  type PackageRoute,
} from './planner';
export interface SetupApi {
  get<T>(url: string): Promise<{ success: boolean; msg: string; obj: T | null }>;
  post<T>(url: string, body: unknown): Promise<{ success: boolean; msg: string; obj: T | null }>;
}
export interface SetupResult {
  tag: string;
  inboundId?: number;
  state: 'ready' | 'error';
  message: string;
}
function advertisedEndpointMatches(row: ExistingInbound, route: PackageRoute, plan: PackagePlan) {
  const stream = coerceInboundJsonField(row.streamSettings);
  const entries = stream.externalProxy;
  return (
    Array.isArray(entries) &&
    entries.some(
      (e) =>
        e.dest === plan.options.address &&
        e.port === route.publicPort &&
        (route.transport === 'xhttp' ||
          (e.sni === route.names[0] &&
            e.verifyPeerCertByName === plan.options.verifyName &&
            e.allowInsecure === false)),
    )
  );
}
export async function createPackageInbounds(
  api: SetupApi,
  plan: PackagePlan,
  template: ExistingInbound | undefined,
  onResult: (result: SetupResult) => void,
  xhttpTemplate?: ExistingInbound,
) {
  // Validate every new payload before making the first write.
  const payloads = plan.routes.map((route) =>
    buildInboundPayload(route, plan.options, route.transport === 'tcp' ? template : xhttpTemplate),
  );
  for (const [index, route] of plan.routes.entries()) {
    let inboundId = route.existingId;
    try {
      if (!inboundId) {
        const created = await api.post<ExistingInbound>('/panel/api/inbounds/add', payloads[index]);
        if (!created.success || !created.obj?.id)
          throw new Error(
            created.msg || 'Inbound creation failed. Refresh the plan before retrying.',
          );
        inboundId = created.obj.id;
      } else {
        const existing = await api.get<ExistingInbound>(`/panel/api/inbounds/get/${inboundId}`);
        if (
          !existing.success ||
          !existing.obj ||
          !advertisedEndpointMatches(existing.obj, route, plan)
        )
          throw new Error(
            'Existing advertised endpoint differs. Review it manually; no existing settings were overwritten.',
          );
      }
      const response = await api.get<HostRecord[]>('/panel/api/hosts/list');
      if (!response.success || !Array.isArray(response.obj))
        throw new Error('Unable to inspect existing advertised endpoints. Refresh and retry.');
      const bound = response.obj.filter((h) => h.inboundIds.includes(inboundId!));
      const expected = buildHostPayload(route, plan.options, inboundId);
      if (
        bound.length &&
        !bound.every(
          (h) =>
            !h.isDisabled &&
            h.port === expected.port &&
            h.hosts.length === 1 &&
            // The Hosts API formats addresses with their explicit port.
            (h.hosts[0] === plan.options.address ||
              h.hosts[0] === withHostPort([plan.options.address], route.publicPort)[0]) &&
            (h.sni ?? '') === expected.sni &&
            h.security === expected.security &&
            (h.hostHeader ?? '') === expected.hostHeader &&
            (h.path ?? '') === expected.path &&
            h.verifyPeerCertByName === expected.verifyPeerCertByName &&
            !h.allowInsecure &&
            !h.excludeFromSubTypes?.length,
        )
      )
        throw new Error(
          'This inbound already has different Host rules. Review them before retrying.',
        );
      if (!bound.length) {
        const host = await api.post('/panel/api/hosts/bulk/add', expected);
        if (!host.success)
          throw new Error(
            host.msg ||
              'Advertised endpoint creation failed. Refresh and retry to reuse the saved inbound.',
          );
      }
      if (plan.options.registerProfiles) {
        const port = await api.post<{ id: number }>('/panel/api/inbounds/packagePorts/add', {
          port: route.publicPort,
        });
        if (!port.success || !port.obj?.id)
          throw new Error(port.msg || 'Public port registration failed. Retry setup.');
        for (const preset of route.packages) {
          const profile = await api.post('/panel/api/inbounds/packageProfiles/add', {
            portId: port.obj.id,
            inboundId,
            name: preset.name,
            sni: route.names[0],
          });
          if (!profile.success)
            throw new Error(profile.msg || 'Package registration failed. Retry setup.');
        }
      }
      onResult({
        tag: route.tag,
        inboundId,
        state: 'ready',
        message: 'Inbound and public endpoint saved. Enable after routing is installed.',
      });
    } catch (error) {
      onResult({
        tag: route.tag,
        inboundId,
        state: 'error',
        message: error instanceof Error ? error.message : 'Setup failed. Refresh before retrying.',
      });
      return false; // Stop; retain explicit partial progress. Never delete existing clients.
    }
  }
  return true;
}

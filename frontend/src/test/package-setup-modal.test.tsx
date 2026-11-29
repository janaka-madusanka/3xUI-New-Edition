import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import PackageSetupModal from '@/features/package-setup/PackageSetupModal';
import { HttpUtil, Msg } from '@/utils';
import { renderWithProviders } from './test-utils';
const source = {
  id: 1,
  port: 443,
  protocol: 'vless',
  remark: 'Template',
  listen: '127.0.0.1',
  streamSettings: {
    network: 'tcp',
    security: 'tls',
    tlsSettings: {
      certificates: [{ certificateFile: '/cert/fullchain.pem', keyFile: '/cert/key.pem' }],
    },
  },
};
const get = vi.mocked(HttpUtil.get),
  post = vi.mocked(HttpUtil.post);
beforeEach(() => {
  get.mockClear();
  post.mockClear();
  get.mockImplementation(
    async (url: string) =>
      new Msg(
        true,
        '',
        url.endsWith('/inbounds/list') ? [source] : url.endsWith('/hosts/list') ? [] : source,
      ),
  );
  post.mockImplementation(
    async (url: string, data?: unknown) =>
      new Msg(true, '', url.endsWith('/inbounds/add') ? { ...(data as object), id: 10 } : {}),
  );
});
function mount() {
  const onSaved = vi.fn();
  renderWithProviders(<PackageSetupModal open onClose={vi.fn()} onSaved={onSaved} />);
  return { onSaved };
}
async function selectOnlyZoom() {
  await waitFor(() =>
    expect(
      (screen.getByRole('button', { name: 'Clear selection' }) as HTMLButtonElement).disabled,
    ).toBe(false),
  );
  fireEvent.change(screen.getByLabelText('Public server hostname / IPv4'), {
    target: { value: 'vpn.example.com' },
  });
  fireEvent.change(screen.getByLabelText('Certificate verification hostname'), {
    target: { value: 'vpn.example.com' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'SLT Router / Fiber Zoom 195 / 490' }));
}
describe('package setup wizard', () => {
  it('reviews routing without writes and blocks creation without a certificate template', async () => {
    mount();
    await selectOnlyZoom();
    fireEvent.click(screen.getByRole('button', { name: 'Review routing plan' }));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await screen.findByText('1 packages / 1 shared routes');
    expect(post).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole('button', { name: 'Save disabled inbounds & public endpoints' }),
    );
    await screen.findByText('Select an existing local TLS inbound as the certificate template.');
    expect(post).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Enable saved inbounds' })).toBeNull();
  });
  it('saves empty disabled drafts, prevents duplicate clicks and requires routing acknowledgement before activation', async () => {
    const { onSaved } = mount();
    await selectOnlyZoom();
    fireEvent.mouseDown(document.getElementById('pkg-template')!.closest('.ant-select')!);
    await waitFor(() =>
      expect(
        document.querySelector('.ant-select-item-option[title="Template (#1)"]'),
      ).not.toBeNull(),
    );
    fireEvent.click(document.querySelector('.ant-select-item-option[title="Template (#1)"]')!);
    fireEvent.click(screen.getByRole('button', { name: 'Review routing plan' }));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await screen.findByText('1 packages / 1 shared routes');
    const save = screen.getByRole('button', { name: 'Save disabled inbounds & public endpoints' });
    fireEvent.click(save);
    fireEvent.click(save);
    const enable = await screen.findByRole('button', { name: 'Enable saved inbounds' });
    expect((enable as HTMLButtonElement).disabled).toBe(true);
    const calls = post.mock.calls.filter((c) => c[0].endsWith('/inbounds/add'));
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({ enable: false, listen: '127.0.0.1', port: 10443 });
    expect(JSON.parse((calls[0][1] as { settings: string }).settings).clients).toEqual([]);
    expect(post.mock.calls.some((c) => c[0].includes('setEnable'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Apply routing & enable automatically' }));
    await screen.findByText(
      'Automatic routing failed. Inbounds remain disabled; existing routing was preserved.',
    );
    expect(post.mock.calls.some((c) => c[0].includes('setEnable'))).toBe(false);
    fireEvent.click(screen.getByRole('checkbox', { name: /I merged existing routes/ }));
    fireEvent.click(enable);
    await waitFor(() =>
      expect(
        post.mock.calls.some(
          (c) => c[0].endsWith('/setEnable/10') && (c[1] as { enable?: boolean }).enable === true,
        ),
      ).toBe(true),
    );
    await screen.findByText('Inbounds enabled. Attach clients and test each package.');
    expect(onSaved).toHaveBeenCalled();
  });
  it('applies routing before activating any saved inbound', async () => {
    mount();
    await selectOnlyZoom();
    fireEvent.mouseDown(document.getElementById('pkg-template')!.closest('.ant-select')!);
    await waitFor(() =>
      expect(
        document.querySelector('.ant-select-item-option[title="Template (#1)"]'),
      ).not.toBeNull(),
    );
    fireEvent.click(document.querySelector('.ant-select-item-option[title="Template (#1)"]')!);
    fireEvent.click(screen.getByRole('button', { name: 'Review routing plan' }));
    await screen.findByText('1 packages / 1 shared routes');
    fireEvent.click(
      screen.getByRole('button', { name: 'Save disabled inbounds & public endpoints' }),
    );
    const auto = await screen.findByRole('button', {
      name: 'Apply routing & enable automatically',
    });
    post.mockImplementation(
      async (url: string) =>
        new Msg(true, '', url.endsWith('/packageRouting/apply') ? { applied: true } : {}),
    );
    fireEvent.click(auto);
    await screen.findByText('Inbounds enabled. Attach clients and test each package.');
    const applyIndex = post.mock.calls.findIndex((c) => c[0].endsWith('/packageRouting/apply'));
    const enableIndex = post.mock.calls.findIndex((c) => c[0].endsWith('/setEnable/10'));
    expect(applyIndex).toBeGreaterThan(-1);
    expect(enableIndex).toBeGreaterThan(applyIndex);
    expect(post.mock.calls[applyIndex][1]).toMatchObject({
      routes: [{ inboundId: 10, publicPort: 443, names: ['zoom.us'], transport: 'tcp' }],
    });
  });
});

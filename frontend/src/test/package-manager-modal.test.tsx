import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import PackageManagerModal from '@/features/package-setup/PackageManagerModal';
import { HttpUtil, Msg } from '@/utils';
import { renderWithProviders } from './test-utils';
const get = vi.mocked(HttpUtil.get),
  post = vi.mocked(HttpUtil.post);
beforeEach(() => {
  get.mockReset();
  post.mockReset();
  get.mockImplementation(
    async (url: string) =>
      new Msg(
        true,
        '',
        url.endsWith('/packagePorts')
          ? [{ id: 1, port: 8443 }]
          : url.endsWith('/packageProfiles')
            ? [
                {
                  id: 1,
                  portId: 1,
                  name: 'Fiber A',
                  sni: 'zoom.us',
                  inboundId: 20,
                  clientGroup: 'a',
                },
                {
                  id: 2,
                  portId: 1,
                  name: 'Fiber B',
                  sni: 'zoom.us',
                  inboundId: 20,
                  clientGroup: 'b',
                },
              ]
            : url.endsWith('/1/clients')
              ? [{ id: 1, email: 'alice', enable: true }]
              : url.endsWith('/2/clients')
                ? [{ id: 2, email: 'bob', enable: true }]
                : url.endsWith('/check')
                  ? {
                      listener: true,
                      securityGroup: 'blocked',
                      message: 'Add an AWS rule, then Retry.',
                    }
                  : [],
      ),
  );
  post.mockImplementation(async () => new Msg(true, '', null));
});
describe('main ports and named package manager', () => {
  it('shows package-specific clients even when both packages share an inbound', async () => {
    renderWithProviders(<PackageManagerModal open onClose={vi.fn()} onSaved={vi.fn()} />);
    await screen.findByText('Fiber A');
    fireEvent.click(screen.getAllByRole('button', { name: 'Manage clients' })[0]);
    await screen.findByText('alice');
    expect(screen.queryByText('bob')).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'Manage clients' })[1]);
    await screen.findByText('bob');
    expect(screen.queryByText('alice')).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });
  it('rechecks fresh AWS status after rules change without modifying server settings', async () => {
    renderWithProviders(<PackageManagerModal open onClose={vi.fn()} onSaved={vi.fn()} />);
    await screen.findByText('Fiber A');
    fireEvent.click(screen.getByRole('button', { name: 'Check port / Retry' }));
    await screen.findByText('Add an AWS rule, then Retry.');
    get.mockImplementation(
      async () =>
        new Msg(true, '', {
          listener: true,
          securityGroup: 'allowed',
          message: 'AWS allows public TCP.',
        }),
    );
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Check port / Retry' }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Check port / Retry' }));
    await screen.findByText('AWS allows public TCP.');
    expect(post).not.toHaveBeenCalled();
  });
});

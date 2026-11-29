import { describe, it, expect, vi } from 'vitest';
import { QuickConnectResolver, resolveBaseUrl } from '../src/syno/qc-resolver';

describe('QuickConnectResolver', () => {
  it('should use LAN address when ping succeeds', async () => {
    const mockPing = vi.fn().mockResolvedValue(true);
    const resolver = new QuickConnectResolver(mockPing);
    const url = await resolver.resolveBaseUrl('my-nas', 'http://192.168.1.100:5000');

    expect(url).toBe('http://192.168.1.100:5000');
    expect(mockPing).toHaveBeenCalledWith('http://192.168.1.100:5000', 1500);
  });

  it('should trim trailing slashes from LAN address when ping succeeds', async () => {
    const mockPing = vi.fn().mockResolvedValue(true);
    const resolver = new QuickConnectResolver(mockPing);
    const url = await resolver.resolveBaseUrl('my-nas', 'http://192.168.1.100:5000///');

    expect(url).toBe('http://192.168.1.100:5000');
    expect(mockPing).toHaveBeenCalledWith('http://192.168.1.100:5000', 1500);
  });

  it('should fallback to quickconnect.to when LAN ping fails', async () => {
    const mockPing = vi.fn().mockResolvedValue(false);
    const resolver = new QuickConnectResolver(mockPing);
    const url = await resolver.resolveBaseUrl('my-nas', 'http://192.168.1.100:5000');

    expect(url).toBe('https://my-nas.quickconnect.to');
  });

  it('should fallback to quickconnect.to when LAN ping throws an error', async () => {
    const mockPing = vi.fn().mockRejectedValue(new Error('Network timeout'));
    const resolver = new QuickConnectResolver(mockPing);
    const url = await resolver.resolveBaseUrl('my-nas', 'http://192.168.1.100:5000');

    expect(url).toBe('https://my-nas.quickconnect.to');
  });

  it('should directly return quickconnect.to if no lanAddress provided', async () => {
    const mockPing = vi.fn();
    const resolver = new QuickConnectResolver(mockPing);
    const url = await resolver.resolveBaseUrl('my-nas', '');

    expect(url).toBe('https://my-nas.quickconnect.to');
    expect(mockPing).not.toHaveBeenCalled();
  });

  it('should directly return quickconnect.to if lanAddress is undefined', async () => {
    const mockPing = vi.fn();
    const resolver = new QuickConnectResolver(mockPing);
    const url = await resolver.resolveBaseUrl('my-nas');

    expect(url).toBe('https://my-nas.quickconnect.to');
    expect(mockPing).not.toHaveBeenCalled();
  });

  it('should throw an error if neither quickConnectId nor lanAddress is provided', async () => {
    const mockPing = vi.fn();
    const resolver = new QuickConnectResolver(mockPing);

    await expect(resolver.resolveBaseUrl('', '')).rejects.toThrow(
      'Please configure QuickConnect ID or LAN Address in settings.'
    );
  });

  describe('resolveBaseUrl standalone function', () => {
    it('should resolve LAN address via standalone helper when ping succeeds', async () => {
      const mockPing = vi.fn().mockResolvedValue(true);
      const url = await resolveBaseUrl('my-nas', 'http://192.168.1.100:5000', mockPing);

      expect(url).toBe('http://192.168.1.100:5000');
      expect(mockPing).toHaveBeenCalledWith('http://192.168.1.100:5000', 1500);
    });

    it('should fallback to quickconnect.to without pingFn provided when lanAddress fails default probe', async () => {
      const url = await resolveBaseUrl('my-nas', 'http://192.168.1.100:5000');
      expect(url).toBe('https://my-nas.quickconnect.to');
    });
  });

  describe('QuickConnect WAN Relay Tunnel & Regional Redirect (External Network)', () => {
    it('should follow sites redirect (errno 4) and establish WAN relay tunnel when outside LAN', async () => {
      // Simulate user outside LAN (192.168.1.100 is unreachable, only relay tunnel responds to ping)
      const mockPing = vi.fn().mockImplementation(async (url: string) => {
        return url === 'https://my-nas.cn3.quickconnect.cn';
      });

      const mockQcFetcher = vi.fn().mockImplementation(async (endpoint: string, body: any[]) => {
        const cmd = body[0]?.command;
        if (endpoint === 'https://global.quickconnect.cn/Serv.php' && cmd === 'get_server_info') {
          return [
            {
              version: 1,
              command: 'get_server_info',
              errno: 4,
              sites: ['cnc.quickconnect.cn'],
            },
          ];
        }
        if (endpoint === 'https://cnc.quickconnect.cn/Serv.php' && cmd === 'get_server_info') {
          return [
            {
              version: 1,
              command: 'get_server_info',
              errno: 0,
              id: 'mainapp_https',
              server: {
                ddns: 'NULL',
                fqdn: 'NULL',
                interface: [{ ip: '192.168.1.100' }],
                external: { ip: '203.0.113.10' },
              },
              service: {
                port: 5001,
                ext_port: 0,
              },
              env: {
                control_host: 'cnc.quickconnect.cn',
                relay_region: 'cn3',
              },
            },
          ];
        }
        if (endpoint === 'https://cnc.quickconnect.cn/Serv.php' && cmd === 'request_tunnel') {
          return [
            {
              version: 1,
              command: 'request_tunnel',
              errno: 0,
              service: {
                port: 5001,
                ext_port: 0,
                relay_dn: 'cn3.quickconnect.cn',
                relay_ip: '198.51.100.20',
                relay_port: 53712,
              },
              env: {
                control_host: 'cnc.quickconnect.cn',
                relay_region: 'cn3',
              },
            },
          ];
        }
        return null;
      });

      const resolver = new QuickConnectResolver(mockPing, mockQcFetcher);
      // Even when LAN address 192.168.1.100 is configured, it must silently skip it when outside LAN and resolve the WAN relay tunnel
      const url = await resolver.resolveBaseUrl('my-nas', 'http://192.168.1.100:5000');

      expect(url).toBe('https://my-nas.cn3.quickconnect.cn');
      expect(mockQcFetcher).toHaveBeenCalledWith(
        'https://cnc.quickconnect.cn/Serv.php',
        expect.arrayContaining([expect.objectContaining({ command: 'request_tunnel', serverID: 'my-nas' })])
      );
    });

    it('should sanitize full QuickConnect URLs pasted into quickConnectId', async () => {
      const mockPing = vi.fn().mockImplementation(async (url: string) => {
        return url === 'https://my-nas.cn3.quickconnect.cn';
      });
      const mockQcFetcher = vi.fn().mockResolvedValue([
        {
          errno: 0,
          server: { interface: [] },
          service: { port: 5001, relay_dn: 'cn3.quickconnect.cn', relay_port: 53712 },
          env: { control_host: 'cnc.quickconnect.cn', relay_region: 'cn3' },
        },
      ]);

      const resolver = new QuickConnectResolver(mockPing, mockQcFetcher);
      const url = await resolver.resolveBaseUrl('https://my-nas.quickconnect.to/');

      expect(url).toBe('https://my-nas.cn3.quickconnect.cn');
    });

    it('should preserve relay_region from tunnel-active item (cn4) and not overwrite with non-tunnel item (cn)', async () => {
      const mockPing = vi.fn().mockImplementation(async (url: string) => {
        return url === 'https://my-nas.cn4.quickconnect.cn';
      });
      const mockQcFetcher = vi.fn().mockResolvedValue([
        {
          command: 'get_server_info',
          errno: 0,
          env: { control_host: 'cnc.quickconnect.cn', relay_region: 'cn4' },
          server: { interface: [{ ip: '192.168.1.100' }], external: { ip: '203.0.113.20' } },
          service: {
            port: 5001,
            ext_port: 0,
            relay_ip: '198.51.100.10',
            relay_dn: 'synr-cn4.MY-NAS.direct.quickconnect.cn',
            relay_port: 31633,
          },
        },
        {
          command: 'get_server_info',
          errno: 0,
          env: { control_host: 'cnc.quickconnect.cn', relay_region: 'cn' },
          server: { interface: [{ ip: '192.168.1.100' }], external: { ip: '203.0.113.20' } },
          service: {
            port: 5000,
            ext_port: 0,
          },
        },
      ]);

      const resolver = new QuickConnectResolver(mockPing, mockQcFetcher);
      const url = await resolver.resolveBaseUrl('my-nas', 'http://192.168.1.100:5000');

      expect(url).toBe('https://my-nas.cn4.quickconnect.cn');
    });

    it('should pass 4000ms timeout to pingFn when probing relay tunnel candidates (P2-6)', async () => {
      const mockPing = vi.fn().mockImplementation(async (url: string) => {
        return url === 'https://my-nas.cn4.quickconnect.cn';
      });
      const mockQcFetcher = vi.fn().mockResolvedValue([
        {
          command: 'get_server_info',
          errno: 0,
          env: { control_host: 'cnc.quickconnect.cn', relay_region: 'cn4' },
          server: { interface: [{ ip: '192.168.1.100' }] },
          service: {
            port: 5001,
            ext_port: 0,
            relay_dn: 'cn4.quickconnect.cn',
            relay_port: 31633,
          },
        },
      ]);

      const resolver = new QuickConnectResolver(mockPing, mockQcFetcher);
      const url = await resolver.resolveBaseUrl('my-nas', 'http://192.168.1.100:5000');

      expect(url).toBe('https://my-nas.cn4.quickconnect.cn');
      expect(mockPing).toHaveBeenCalledWith('http://192.168.1.100:5000', 1500);
      expect(mockPing).toHaveBeenCalledWith('https://my-nas.cn4.quickconnect.cn', 4000);
    });
  });
});

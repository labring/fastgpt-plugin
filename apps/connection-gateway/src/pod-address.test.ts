import { describe, expect, it } from 'vitest';

import { resolveGatewayInternalUrl } from './pod-address';

describe('resolveGatewayInternalUrl', () => {
  it('prefers explicit CONNECTION_GATEWAY_INTERNAL_URL and strips trailing slash', () => {
    expect(
      resolveGatewayInternalUrl({
        explicitUrl: 'http://gw-0.gw-headless.ns.svc:3010/',
        podIp: '100.64.1.10',
        port: 3010
      })
    ).toBe('http://gw-0.gw-headless.ns.svc:3010');
  });

  it('uses POD_IP when explicit URL is omitted', () => {
    expect(
      resolveGatewayInternalUrl({
        podIp: '100.64.1.12',
        port: 3010
      })
    ).toBe('http://100.64.1.12:3010');
  });

  it('auto-detects eth0 non-loopback IPv4 when neither URL nor POD_IP is configured', () => {
    expect(
      resolveGatewayInternalUrl({
        port: 3010,
        interfaces: {
          lo: [
            {
              address: '127.0.0.1',
              netmask: '255.0.0.0',
              family: 'IPv4',
              mac: '00:00:00:00:00:00',
              internal: true,
              cidr: '127.0.0.1/8'
            }
          ],
          docker0: [
            {
              address: '172.17.0.1',
              netmask: '255.255.0.0',
              family: 'IPv4',
              mac: '00:00:00:00:00:01',
              internal: false,
              cidr: '172.17.0.1/16'
            }
          ],
          eth0: [
            {
              address: '100.64.2.35',
              netmask: '255.255.255.0',
              family: 'IPv4',
              mac: '00:00:00:00:00:02',
              internal: false,
              cidr: '100.64.2.35/24'
            }
          ]
        }
      })
    ).toBe('http://100.64.2.35:3010');
  });

  it('falls back to 127.0.0.1 when no non-loopback IPv4 interface exists', () => {
    expect(
      resolveGatewayInternalUrl({
        port: 3010,
        interfaces: {
          lo: [
            {
              address: '127.0.0.1',
              netmask: '255.0.0.0',
              family: 'IPv4',
              mac: '00:00:00:00:00:00',
              internal: true,
              cidr: '127.0.0.1/8'
            }
          ]
        }
      })
    ).toBe('http://127.0.0.1:3010');
  });
});

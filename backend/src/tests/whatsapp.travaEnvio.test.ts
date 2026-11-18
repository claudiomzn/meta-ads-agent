import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EvolutionTransport } from '../services/whatsapp/transport.js';

// Trava única de envio: sem WHATSAPP_ENVIO=ligado, nada sai pela Evolution.

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ key: { id: 'abc' } }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const novo = () => new EvolutionTransport('https://evolution.exemplo.test', 'k', 'inst');

describe('trava única de envio do WhatsApp', () => {
  it('sem WHATSAPP_ENVIO não chama a Evolution, devolve false e avisa sem vazar número/texto', async () => {
    vi.stubEnv('WHATSAPP_ENVIO', '');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ok = await novo().sendText('5592999990000', 'texto secreto');
    expect(ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    const log = warn.mock.calls.flat().join(' ');
    expect(log).toContain('[whatsapp:bloqueado]');
    expect(log).not.toContain('5592999990000');
    expect(log).not.toContain('texto secreto');
  });

  it('valor diferente de "ligado" também bloqueia', async () => {
    vi.stubEnv('WHATSAPP_ENVIO', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await novo().sendText('5592999990000', 'oi')).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('com WHATSAPP_ENVIO=ligado envia', async () => {
    vi.stubEnv('WHATSAPP_ENVIO', 'ligado');
    expect(await novo().sendText('5592999990000', 'oi')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// @vitest-environment jsdom
/**
 * ARCHIVO: notificaciones.test.js
 * PROPÓSITO: suscribirEnVivo() (SSE de /notificaciones/stream,
 *            api/notificaciones.js). Un 401/403 del propio stream significa
 *            un token muerto (expiró, se revocó, o el servidor lo rechaza):
 *            el token se lee UNA sola vez al suscribirse y nunca se vuelve a
 *            leer de sessionStorage, así que reintentar con backoff para
 *            siempre repetiría la misma falla contra ese mismo token, sin
 *            ninguna señal de que algo esté mal — y dependería por completo
 *            de que el polling de respaldo (api/client.js, que sí lee
 *            sessionStorage en cada petición vía axios) sea quien más tarde
 *            note la sesión caída. Esta suite fija que el canal deja de
 *            reintentar ante un 401/403 y entra al mismo flujo de "sesión
 *            inválida" (invalidarSesion, api/client.js) que ya usa el
 *            interceptor de axios — sin tocarlo para cualquier otra caída
 *            (red, 5xx), que debe seguir reintentando igual que antes.
 *
 * Ejecutar: npm test (vitest)
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../client', () => ({
  default: { get: vi.fn(), put: vi.fn() },
  invalidarSesion: vi.fn(),
}));

const { invalidarSesion } = await import('../client');
const { suscribirEnVivo } = await import('../notificaciones');

function respuestaError(status, cuerpo) {
  return {
    ok: false,
    status,
    body: null,
    json: cuerpo instanceof Error ? vi.fn().mockRejectedValue(cuerpo) : vi.fn().mockResolvedValue(cuerpo ?? {}),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  sessionStorage.setItem('pspp_token', 'JWT-DE-SESION');
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('suscribirEnVivo — 401/403 del stream (token muerto)', () => {
  test('401: invalida la sesión con el código del cuerpo y no vuelve a llamar al stream', async () => {
    fetch.mockResolvedValue(respuestaError(401, { codigo: 'AUTH_TOKEN_EXPIRED' }));
    const cancelar = suscribirEnVivo(vi.fn());

    await vi.advanceTimersByTimeAsync(0);
    expect(invalidarSesion).toHaveBeenCalledTimes(1);
    expect(invalidarSesion).toHaveBeenCalledWith('AUTH_TOKEN_EXPIRED');
    expect(fetch).toHaveBeenCalledTimes(1);

    // Ni dejando correr de sobra el tope del backoff (30 s) reintenta: el
    // ciclo ya no sigue corriendo, a diferencia de cualquier otra caída.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(1);

    cancelar();
  });

  test('403: misma reacción que un 401 (deja de reintentar y entra al flujo de sesión inválida)', async () => {
    fetch.mockResolvedValue(respuestaError(403, { codigo: 'AUTH_SESSION_REVOKED' }));
    const cancelar = suscribirEnVivo(vi.fn());

    await vi.advanceTimersByTimeAsync(0);
    expect(invalidarSesion).toHaveBeenCalledWith('AUTH_SESSION_REVOKED');
    expect(fetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(1);

    cancelar();
  });

  test('401 con cuerpo vacío/no JSON no revienta: igual invalida la sesión', async () => {
    fetch.mockResolvedValue(respuestaError(401, new Error('Unexpected end of JSON input')));
    const cancelar = suscribirEnVivo(vi.fn());

    await vi.advanceTimersByTimeAsync(0);
    expect(invalidarSesion).toHaveBeenCalledWith(undefined);
    expect(fetch).toHaveBeenCalledTimes(1);

    cancelar();
  });
});

describe('suscribirEnVivo — cualquier otra caída sigue reintentando, sin tocar la sesión', () => {
  test('un 500 no invalida la sesión y reintenta con backoff', async () => {
    fetch.mockResolvedValue(respuestaError(500));
    const cancelar = suscribirEnVivo(vi.fn());

    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(invalidarSesion).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000); // primer reintento del backoff: 1 s
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(invalidarSesion).not.toHaveBeenCalled();

    cancelar();
  });

  test('un error de red (fetch rechaza) tampoco invalida la sesión y reintenta', async () => {
    fetch.mockRejectedValue(new Error('Network Error'));
    const cancelar = suscribirEnVivo(vi.fn());

    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(invalidarSesion).not.toHaveBeenCalled();

    cancelar();
  });
});

describe('suscribirEnVivo — cancelación', () => {
  test('cancelar() antes de que llegue el 401 evita la invalidación', async () => {
    let resolver;
    fetch.mockImplementation(() => new Promise((resolve) => { resolver = resolve; }));
    const cancelar = suscribirEnVivo(vi.fn());

    cancelar();
    resolver(respuestaError(401, { codigo: 'AUTH_TOKEN_EXPIRED' }));
    await vi.advanceTimersByTimeAsync(0);

    expect(invalidarSesion).not.toHaveBeenCalled();
  });
});

import {DaptinClient, InMemoryTokenStore} from '../lib/main';

describe('DaptinClient token stores', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

  afterEach(() => {
    if (originalWindow) {
      Object.defineProperty(globalThis, 'window', originalWindow);
    } else {
      delete (globalThis as any).window;
    }
  });

  test('uses isolated in-memory stores when browser storage is unavailable', () => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {get localStorage() { throw new Error('Storage is blocked'); }}
    });

    const first = new DaptinClient('http://localhost:6336');
    const second = new DaptinClient('http://localhost:6336');

    expect(first.tokenGetter).toBeInstanceOf(InMemoryTokenStore);
    first.tokenGetter.setToken!('session');
    expect(first.tokenGetter.getToken()).toBe('session');
    expect(second.tokenGetter.getToken()).toBeNull();
  });

  test('reads the browser token, stores it, and removes it on sign-out', async () => {
    const storage = {getItem: jest.fn(() => 'stored'), setItem: jest.fn(), removeItem: jest.fn()};
    Object.defineProperty(globalThis, 'window', {configurable: true, value: {localStorage: storage}});

    const client = new DaptinClient('http://localhost:6336');
    expect(client.tokenGetter.getToken()).toBe('stored');
    expect(storage.getItem).toHaveBeenCalledWith('token');
    client.tokenGetter.setToken!('new-session');
    expect(storage.setItem).toHaveBeenCalledWith('token', 'new-session');
    await client.authManager.signout();
    expect(storage.removeItem).toHaveBeenCalledWith('token');
  });
});

export interface TokenGetter {
  getToken(): string | null | undefined;
  setToken?(token: string | null): void;
}

export class InMemoryTokenStore implements TokenGetter {
  constructor(private token: string | null = null) {}

  getToken(): string | null {
    return this.token;
  }

  setToken(token: string | null): void {
    this.token = token;
  }
}

export interface AppConfigProvider {
  [propName: string]: any;
}

export interface LocalStorage {
  getItem(key): string

  setItem(key, value)
}

export class InMemoryLocalStorage {
  data: object;

  getItem(key) {
    return this.data[key]
  }

  setItem(key, value) {
    this.data[key] = value;
  }
}




// A lib não é segura para chamadas concorrentes e a numeração precisa ser sequencial:
// todas as operações com a SEFAZ passam por esta fila.
let fila: Promise<unknown> = Promise.resolve();

export function emFila<T>(fn: () => Promise<T>): Promise<T> {
  const p = fila.then(fn, fn);
  fila = p.catch(() => undefined);
  return p;
}

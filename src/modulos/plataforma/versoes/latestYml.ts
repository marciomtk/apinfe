/*
 * Leitura do latest.yml que o electron-builder gera junto do instalador. Formato:
 *   version: 1.0.1
 *   files:
 *     - url: App-Setup-1.0.1.exe
 *       sha512: ...
 *       size: 87425691
 *   path: App-Setup-1.0.1.exe
 *   sha512: ...
 *   releaseDate: '2026-10-09T04:05:00.000Z'
 * (mesma lógica de RinoErp/src/utils/latestYml.ts, que valida antes do envio)
 */

export type LatestYml = {
  versao: string;
  /** Arquivos indicados (instaladores) */
  arquivos: string[];
  /** Tamanho de cada arquivo, quando informado (size) */
  tamanhos: Record<string, number>;
  releaseDate: string | null;
  notas: string;
};

const tirarAspas = (s: string) => s.trim().replace(/^['"]|['"]$/g, '');

export function lerLatestYml(texto: string): LatestYml {
  const versao = /^version:\s*(.+)$/m.exec(texto)?.[1];
  if (!versao) throw new Error('latest.yml sem o campo version');
  const tamanhos: Record<string, number> = {};
  const urls = [...texto.matchAll(/^\s*-\s*url:\s*(.+)$((?:\r?\n[ \t]+(?![ \t-]).*)*)/gm)].map((m) => {
    const nome = tirarAspas(m[1]!);
    const size = /^\s*size:\s*(\d+)/m.exec(m[2] ?? '')?.[1];
    if (size) tamanhos[nome] = Number(size);
    return nome;
  });
  const path = /^path:\s*(.+)$/m.exec(texto)?.[1];
  const arquivos = [...new Set([...urls, ...(path ? [tirarAspas(path)] : [])])];
  if (!arquivos.length) throw new Error('latest.yml não indica o arquivo do instalador');
  const releaseDate = /^releaseDate:\s*(.+)$/m.exec(texto)?.[1];
  return { versao: tirarAspas(versao), arquivos, tamanhos, releaseDate: releaseDate ? tirarAspas(releaseDate) : null, notas: lerNotas(texto) };
}

/** releaseNotes em linha única ou em bloco (|- / |) */
function lerNotas(texto: string) {
  const m = /^releaseNotes:[ \t]*(.*)((?:\r?\n[ \t]+.*)*)/m.exec(texto);
  if (!m) return '';
  const linha = m[1]!.trim();
  if (linha && !/^[|>][-+]?$/.test(linha)) return tirarAspas(linha);
  return (m[2] ?? '')
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => l.replace(/^[ \t]{2}/, ''))
    .join('\n');
}

/** Grava as novidades no campo releaseNotes (o electron-updater mostra ao usuário) */
export function comNovidades(texto: string, novidades: string) {
  // remove um releaseNotes anterior (linha única ou bloco indentado)
  const semNotas = texto.replace(/^releaseNotes:.*(?:\r?\n[ \t]+.*)*\r?\n?/m, '');
  const notas = novidades.trim();
  if (!notas) return semNotas;
  const bloco = notas
    .split(/\r?\n/)
    .map((l) => `  ${l}`)
    .join('\n');
  return `${semNotas.replace(/\s*$/, '')}\nreleaseNotes: |-\n${bloco}\n`;
}

/** Compara versões semver simples (1.2.10 > 1.2.9). Sufixos (-beta) contam como anteriores. */
export function compararVersoes(a: string, b: string) {
  const partes = (v: string) => {
    const [base = '', pre] = v.split('-');
    return { nums: base.split('.').map((n) => Number(n) || 0), pre };
  };
  const pa = partes(a);
  const pb = partes(b);
  for (let i = 0; i < Math.max(pa.nums.length, pb.nums.length); i++) {
    const d = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0);
    if (d) return Math.sign(d);
  }
  if (pa.pre && !pb.pre) return -1;
  if (!pa.pre && pb.pre) return 1;
  return (pa.pre ?? '').localeCompare(pb.pre ?? '');
}

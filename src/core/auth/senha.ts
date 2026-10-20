import { randomBytes, randomInt, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt) as (senha: string, sal: Buffer, tamanho: number) => Promise<Buffer>;
const TAMANHO = 64;

/** Senha mínima dos usuários do ERP (redefinição e troca em "Meu acesso") */
export const SENHA_MINIMA_ERP = 6;

/** Hash de senha com scrypt (nativo do Node, sem dependência). Formato: scrypt$<sal>$<hash> em base64 */
export async function gerarHashSenha(senha: string) {
  const sal = randomBytes(16);
  const hash = await scryptAsync(senha.normalize('NFKC'), sal, TAMANHO);
  return `scrypt$${sal.toString('base64')}$${hash.toString('base64')}`;
}

export async function conferirSenha(senha: string, armazenado: string | null | undefined) {
  if (!armazenado) return false;
  const [algoritmo, sal, hash] = armazenado.split('$');
  if (algoritmo !== 'scrypt' || !sal || !hash) return false;
  const esperado = Buffer.from(hash, 'base64');
  const obtido = await scryptAsync(senha.normalize('NFKC'), Buffer.from(sal, 'base64'), esperado.length);
  return timingSafeEqual(esperado, obtido);
}

/** Sem caracteres que se confundem ao digitar (0/o, 1/l/i) */
const ALFABETO_SENHA_INICIAL = 'abcdefghjkmnpqrstuvwxyz23456789';

/** Senha inicial simples (enviada no e-mail de boas-vindas); o usuário pode trocá-la depois */
export function gerarSenhaInicial(tamanho = 6) {
  return Array.from({ length: tamanho }, () => ALFABETO_SENHA_INICIAL[randomInt(ALFABETO_SENHA_INICIAL.length)]).join('');
}

/** Token aleatório (redefinição de senha): o valor vai no link; no banco fica só o hash */
export function gerarToken() {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashToken(token) };
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

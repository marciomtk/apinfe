import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { env } from '../config/env.js';
import { ErroApi } from './erros.js';

/**
 * Criptografia de segredos guardados no banco (ex.: chave privada da Cora), com AES-256-GCM.
 * A chave fica só no .env da API (CHAVE_CIFRAGEM): quem lê o banco não consegue abrir o segredo.
 * Formato gravado: v1:<iv>:<tag>:<dados>, tudo em base64.
 */

function chave() {
  const k = Buffer.from(env.CHAVE_CIFRAGEM, 'base64');
  if (k.length !== 32)
    throw new ErroApi(503, 'A API não tem CHAVE_CIFRAGEM válida no .env (32 bytes em base64). Configure-a e reinicie a API.', 'cifragem_nao_configurada');
  return k;
}

export function cifrar(texto: string) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', chave(), iv);
  const dados = Buffer.concat([c.update(texto, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), dados.toString('base64')].join(':');
}

export function decifrar(gravado: string) {
  const [versao, iv, tag, dados] = gravado.split(':');
  if (versao !== 'v1' || !iv || !tag || !dados) throw new Error('Segredo em formato desconhecido');
  try {
    const d = createDecipheriv('aes-256-gcm', chave(), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(dados, 'base64')), d.final()]).toString('utf8');
  } catch (e) {
    if (e instanceof ErroApi) throw e;
    throw new ErroApi(503, 'Não foi possível abrir as credenciais salvas (a CHAVE_CIFRAGEM mudou?). Envie as credenciais de novo.', 'segredo_ilegivel');
  }
}

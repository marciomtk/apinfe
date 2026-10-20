import { SignJWT, jwtVerify } from 'jose';
import { env } from '../../config/env.js';

const chave = new TextEncoder().encode(env.JWT_SECRET);
const EMISSOR = 'api-rinoerp';

/**
 * Quem está chamando a API. Dois escopos que nunca se misturam:
 *  - plataforma: equipe do SaaS (área /adm), enxerga todos os tenants;
 *  - tenant: usuário do ERP, preso ao próprio tenant.
 */
export type UsuarioToken =
  | { escopo: 'plataforma'; id: string; nome: string; tipo: 'master' | 'operador' }
  | { escopo: 'tenant'; id: string; nome: string; tenantId: string; perfil: 'administrador' | 'usuario' };

export async function emitirToken(u: UsuarioToken) {
  const { id, ...dados } = u;
  return new SignJWT(dados).setProtectedHeader({ alg: 'HS256' }).setSubject(id).setIssuer(EMISSOR).setIssuedAt().setExpirationTime(env.JWT_EXPIRA_EM).sign(chave);
}

export async function lerToken(token: string): Promise<UsuarioToken> {
  const { payload } = await jwtVerify(token, chave, { issuer: EMISSOR, algorithms: ['HS256'] });
  return { ...(payload as unknown as Omit<UsuarioToken, 'id'>), id: payload.sub! } as UsuarioToken;
}

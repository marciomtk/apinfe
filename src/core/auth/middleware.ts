import type { NextFunction, Request, Response } from 'express';
import { lerToken, type UsuarioToken } from './token.js';
import { ErroApi, naoAutenticado, semPermissao } from '../erros.js';

declare global {
  namespace Express {
    interface Request {
      /** Usuário autenticado (preenchido por autenticar()) */
      usuario?: UsuarioToken;
    }
  }
}

/** Exige token Bearer válido do escopo informado */
export function autenticar(escopo: UsuarioToken['escopo']) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const [tipo, token] = (req.header('authorization') ?? '').split(' ');
    if (tipo !== 'Bearer' || !token) throw naoAutenticado();
    let usuario: UsuarioToken;
    try {
      usuario = await lerToken(token);
    } catch {
      throw new ErroApi(401, 'Sessão expirada. Faça login novamente.', 'sessao_expirada');
    }
    if (usuario.escopo !== escopo) throw semPermissao('Token de outro escopo para esta rota');
    req.usuario = usuario;
    next();
  };
}

/** Só o usuário master da plataforma */
export function exigirMaster(req: Request, _res: Response, next: NextFunction) {
  if (req.usuario?.escopo !== 'plataforma' || req.usuario.tipo !== 'master') throw semPermissao();
  next();
}

/** Só administradores do tenant */
export function exigirAdministrador(req: Request, _res: Response, next: NextFunction) {
  if (req.usuario?.escopo !== 'tenant' || req.usuario.perfil !== 'administrador') throw semPermissao();
  next();
}

/**
 * Limite simples de tentativas (ex.: login): `max` por janela de `ms` para a mesma chave.
 * Em memória: com várias instâncias da API, troque por Redis.
 */
export function limitarTentativas(max: number, ms: number, chave: (req: Request) => string) {
  const tentativas = new Map<string, { n: number; ate: number }>();
  return (req: Request, _res: Response, next: NextFunction) => {
    const k = chave(req);
    const agora = Date.now();
    const t = tentativas.get(k);
    if (!t || t.ate < agora) tentativas.set(k, { n: 1, ate: agora + ms });
    else if (++t.n > max) throw new ErroApi(429, 'Muitas tentativas. Aguarde alguns minutos e tente de novo.', 'muitas_tentativas');
    if (tentativas.size > 10_000) for (const [c, v] of tentativas) if (v.ate < agora) tentativas.delete(c);
    next();
  };
}

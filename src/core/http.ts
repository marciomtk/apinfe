import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { ErroApi, requisicaoInvalida, traduzirErroBanco } from './erros.js';
import { comPlataforma, comTenant, type Trx } from '../db/contexto.js';
import { naoAutenticado } from './erros.js';

/** Valida (e converte) dados com zod; erro 400 com a mensagem por campo */
export function validar<T extends z.ZodType>(esquema: T, dados: unknown): z.infer<T> {
  const r = esquema.safeParse(dados);
  if (r.success) return r.data;
  const campos: Record<string, string> = {};
  for (const i of r.error.issues) {
    const campo = i.path.join('.') || '_';
    campos[campo] ??= i.message;
  }
  throw requisicaoInvalida('Verifique os campos informados', campos);
}

/** Transação no tenant do usuário logado (rotas do ERP); GET abre só para leitura (responde sem esperar o commit) */
export function noTenant<T>(req: Request, fn: (trx: Trx) => Promise<T>) {
  const u = req.usuario;
  if (!u || u.escopo !== 'tenant') throw naoAutenticado();
  return comTenant(u.tenantId, u.id, fn, req.method === 'GET');
}

/** Erros de concorrência em que repetir a transação inteira resolve (nada foi gravado) */
const REPETIVEIS = new Set(['40P01', '40001', '55P03']);

/**
 * Repete a transação quando o banco a desfez por concorrência (deadlock, serialização ou espera de trava
 * esgotada), com uma pequena espera aleatória. Use só com operações idempotentes ou atômicas: a transação
 * desfeita não deixou nada gravado.
 */
export async function repetirSeConcorrencia<T>(fn: () => Promise<T>, tentativas = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tentativas || !REPETIVEIS.has((e as { code?: string }).code ?? '')) throw e;
      await new Promise((r) => setTimeout(r, 25 * 2 ** i + Math.random() * 50));
    }
  }
}

/** Transação da plataforma com o usuário do adm logado (rotas /api/plataforma) */
export function naPlataforma<T>(req: Request, fn: (trx: Trx) => Promise<T>) {
  const u = req.usuario;
  if (!u || u.escopo !== 'plataforma') throw naoAutenticado();
  return comPlataforma(u.id, fn);
}

/** CORS para o frontend (origens do .env) */
export function cors(origens: string[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const origem = req.header('origin');
    if (origem && origens.includes(origem)) {
      res.setHeader('Access-Control-Allow-Origin', origem);
      res.setHeader('Vary', 'Origin');
      // X-Pdv-Token: o token do PDV instalado (aplicativo da frente de caixa)
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Pdv-Token');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  };
}

/** Respostas de erro padronizadas: { erro, codigo, campos? } */
export function tratarErros(err: unknown, _req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) return next(err);
  const e = err instanceof ErroApi ? err : traduzirErroBanco(err);
  if (e) return res.status(e.status).json({ erro: e.message, codigo: e.codigo, ...(e.campos && { campos: e.campos }) });
  if ((err as { type?: string })?.type === 'entity.parse.failed') return res.status(400).json({ erro: 'JSON inválido', codigo: 'requisicao_invalida' });
  console.error(err);
  res.status(500).json({ erro: 'Erro interno. Tente novamente em instantes.', codigo: 'erro_interno' });
}

/* ---------- Validadores reutilizáveis ---------- */

export const zUuid = z.uuid({ error: 'Identificador inválido' });
/** Texto opcional: aceita ausente/null e grava '' */
export const zTexto = (max = 255) => z.string().trim().max(max, `Máximo de ${max} caracteres`).nullish().transform((v) => v ?? '');
export const zObrigatorio = (max = 255) => z.string({ error: 'Campo obrigatório' }).trim().min(1, 'Campo obrigatório').max(max, `Máximo de ${max} caracteres`);
export const zEmail = z.string({ error: 'Campo obrigatório' }).trim().toLowerCase().pipe(z.email({ error: 'E-mail inválido' }));
/** Usuário de login (adm e ERP): minúsculas, sem espaço nem acento */
export const zUsuarioLogin = z
  .string({ error: 'Campo obrigatório' })
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9._-]{3,40}$/, 'Use de 3 a 40 letras sem acento, números, ponto, hífen ou sublinhado');
export const zData = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida (use AAAA-MM-DD)');
export const zSoDigitos = z.string().transform((v) => v.replace(/\D/g, ''));

/** Paginação padrão das listagens: ?pagina=1&limite=50 */
export const zPaginacao = z.object({
  pagina: z.coerce.number().int().min(1).default(1),
  limite: z.coerce.number().int().min(1).max(500).default(50),
});

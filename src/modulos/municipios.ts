import { Router } from 'express';
import type { Request } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { naoAutenticado, requisicaoInvalida } from '../core/erros.js';
import { naPlataforma, noTenant, validar } from '../core/http.js';
import type { Trx } from '../db/contexto.js';

/**
 * /municipios — estados e municípios do IBGE (tabelas públicas), para os campos de cidade dos cadastros.
 * Montado no ERP e na plataforma (já autenticados): cada um lê no próprio contexto.
 */
export const municipiosRotas = Router();

/** Lê no contexto de quem chamou (ERP ou adm); as tabelas são públicas para os dois */
const naSessao = <T>(req: Request, fn: (trx: Trx) => Promise<T>) => {
  if (req.usuario?.escopo === 'tenant') return noTenant(req, fn);
  if (req.usuario?.escopo === 'plataforma') return naPlataforma(req, fn);
  throw naoAutenticado();
};

/** Tira acentos e põe em minúsculas, igual ao que o SQL faz na coluna (busca "sao" acha "SÃO") */
const ACENTOS = 'áàâãäéèêëíìîïóòôõöúùûüçñ';
const SEM_ACENTO = 'aaaaaeeeeiiiiooooouuuucn';
export const semAcento = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

const zBusca = z.object({
  uf: z
    .string()
    .regex(/^[A-Za-z]{2}$/, 'UF inválida')
    .transform((v) => v.toUpperCase())
    .optional(),
  busca: z.string().trim().max(60).optional(),
  /** Até 1000: com a UF dá para trazer o estado inteiro (o maior, MG, tem 853 municípios) */
  limite: z.coerce.number().int().min(1).max(1000).default(30),
});

// GET /municipios/estados → [{ codigo, sigla, nome, regiao }]
municipiosRotas.get('/estados', async (req, res) => {
  res.json(await naSessao(req, (trx) => trx.selectFrom('estados').selectAll().orderBy('sigla').execute()));
});

// GET /municipios?uf=BA&busca=teix → até `limite` municípios (começando pelo nome que começa com o texto)
municipiosRotas.get('/', async (req, res) => {
  const f = validar(zBusca, req.query);
  res.json(
    await naSessao(req, async (trx) => {
      const termo = semAcento(f.busca ?? '');
      const nomeSemAcento = sql<string>`translate(lower(nome), ${ACENTOS}, ${SEM_ACENTO})`;
      return trx
        .selectFrom('municipios')
        .select(['codigo', 'nome', 'uf'])
        .$if(!!f.uf, (q) => q.where('uf', '=', f.uf!))
        .$if(!!termo, (q) => q.where(nomeSemAcento, 'like', `%${termo.replace(/[%_\\]/g, (c) => `\\${c}`)}%`))
        // Primeiro os que começam com o texto digitado
        .orderBy(sql`case when ${nomeSemAcento} like ${`${termo}%`} then 0 else 1 end`)
        .orderBy('nome')
        .limit(f.limite)
        .execute();
    }),
  );
});

// GET /municipios/2931350 → { codigo, nome, uf }
municipiosRotas.get('/:codigo', async (req, res) => {
  const codigo = validar(z.coerce.number().int().min(1000000).max(9999999), req.params.codigo);
  const m = await naSessao(req, (trx) => trx.selectFrom('municipios').select(['codigo', 'nome', 'uf']).where('codigo', '=', codigo).executeTakeFirst());
  if (!m) throw requisicaoInvalida('Município não encontrado');
  res.json(m);
});

/**
 * Confere o código IBGE informado num cadastro e devolve o nome/UF oficiais (a API grava esses, não o texto
 * digitado). null = sem código. Erro de campo no caminho informado (ex.: 'endereco.cidadeIbge').
 */
export async function conferirMunicipio(trx: Trx, codigo: number | null | undefined, campo = 'endereco.cidadeIbge') {
  if (!codigo) return null;
  const m = await trx.selectFrom('municipios').select(['codigo', 'nome', 'uf']).where('codigo', '=', codigo).executeTakeFirst();
  if (!m) throw requisicaoInvalida('Cidade não encontrada na tabela do IBGE', { [campo]: 'Escolha a cidade da lista' });
  return m;
}

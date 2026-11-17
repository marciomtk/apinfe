import { Router } from 'express';
import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { naoEncontrado } from '../../../core/erros.js';
import { noTenant, validar, zPaginacao, zUuid } from '../../../core/http.js';

/*
 * /api/servicos — cadastro de serviços (usado na OS e no orçamento). A lista da tela vem paginada; o combo da OS
 * pesquisa em /busca (só ativos e que não são "tomado"). Excluir não mexe nas OS: o item guarda nome e valor.
 */
export const servicosRotas = Router();

const TIPOS = ['prestado', 'tomado', 'prestado_tomado'] as const;
const centavos = (v: number) => Math.round(v * 100) / 100;

const zServico = z.object({
  descricao: z.string().trim().min(1, 'Informe o nome do serviço').max(100, 'Até 100 caracteres'),
  codigoInterno: z.string().trim().max(60).default(''),
  tipo: z.enum(TIPOS).default('prestado'),
  valor: z.coerce.number().min(0).default(0).transform(centavos),
  custo: z.coerce.number().min(0).default(0).transform(centavos),
  ativo: z.boolean().default(true),
});

const COLUNAS = ['id', 'codigo', 'descricao', 'codigoInterno', 'tipo', 'valor', 'custo', 'ativo', 'criadoEm'] as const;
type Linha = { id: string; codigo: string; descricao: string; codigoInterno: string; tipo: string; valor: string; custo: string; ativo: boolean; criadoEm: Date };
const paraServico = (l: Linha) => ({ ...l, codigo: Number(l.codigo), valor: Number(l.valor), custo: Number(l.custo), criadoEm: l.criadoEm.toISOString() });

const escapar = (s: string) => `%${s.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;

async function obter(trx: Trx, id: string) {
  const l = await trx.selectFrom('servicos').select(COLUNAS).where('id', '=', id).executeTakeFirst();
  if (!l) throw naoEncontrado('Serviço não encontrado');
  return paraServico(l as Linha);
}

/* ---------- Lista paginada (tela de serviços) ---------- */

const ORDENAVEIS = ['descricao', 'codigo', 'tipo', 'custo', 'valor', 'situacao'] as const;
const zFiltro = zPaginacao.extend({
  busca: z.string().trim().max(100).optional(),
  aba: z.enum(['ativo', 'inativo', 'todos']).default('todos'),
  ordem: z.enum(ORDENAVEIS).default('descricao'),
  direcao: z.enum(['asc', 'desc']).default('asc'),
});

function filtrar(trx: Trx, busca?: string) {
  let q = trx.selectFrom('servicos');
  if (busca) q = q.where((eb) => eb.or([eb('descricao', 'ilike', escapar(busca)), eb('codigoInterno', 'ilike', escapar(busca))]));
  return q;
}

// GET /api/servicos/pagina?busca=&aba=ativo|inativo|todos&pagina=1&limite=10&ordem=descricao&direcao=asc
servicosRotas.get('/pagina', async (req, res) => {
  const f = validar(zFiltro, req.query);
  res.json(
    await noTenant(req, async (trx) => {
      const base = filtrar(trx, f.busca);
      const c = await base
        .select((eb) => [eb.fn.countAll<string>().as('todos'), sql<string>`count(*) filter (where ativo)`.as('ativo'), sql<string>`count(*) filter (where not ativo)`.as('inativo')])
        .select(sql<boolean>`exists (select 1 from servicos)`.as('existe'))
        .executeTakeFirstOrThrow();
      const contagens = { todos: Number(c.todos), ativo: Number(c.ativo), inativo: Number(c.inativo) };
      const consulta = f.aba === 'todos' ? base : base.where('ativo', '=', f.aba === 'ativo');
      const coluna = { descricao: sql`lower(descricao)`, codigo: sql`lower(codigo_interno)`, tipo: sql`tipo`, custo: sql`custo`, valor: sql`valor`, situacao: sql`not ativo` }[f.ordem];
      const linhas = await consulta
        .select(COLUNAS)
        .orderBy(f.direcao === 'asc' ? sql`${coluna} asc` : sql`${coluna} desc`)
        .orderBy('codigo')
        .limit(f.limite)
        .offset((f.pagina - 1) * f.limite)
        .execute();
      return { itens: linhas.map((l) => paraServico(l as Linha)), total: contagens[f.aba], pagina: f.pagina, limite: f.limite, contagens, existe: c.existe };
    }),
  );
});

// GET /api/servicos/busca?busca=&ids=a,b → combo da OS: ativos que não são "tomado" (até 50) + os ids pedidos (já escolhidos)
servicosRotas.get('/busca', async (req, res) => {
  const { busca, ids } = validar(z.object({ busca: z.string().trim().max(100).optional(), ids: z.string().optional() }), req.query);
  const pedidos = (ids ?? '').split(',').filter((x) => zUuid.safeParse(x).success).slice(0, 200);
  res.json(
    await noTenant(req, async (trx) => {
      const achados = await filtrar(trx, busca).select(COLUNAS).where('ativo', '=', true).where('tipo', '<>', 'tomado').orderBy(sql`lower(descricao)`).limit(50).execute();
      const extras = pedidos.length ? await trx.selectFrom('servicos').select(COLUNAS).where('id', 'in', pedidos).execute() : [];
      const vistos = new Set<string>();
      return [...achados, ...extras].filter((l) => !vistos.has(l.id) && vistos.add(l.id)).map((l) => paraServico(l as Linha));
    }),
  );
});

// POST /api/servicos → cadastra (201)
servicosRotas.post('/', async (req, res) => {
  const d = validar(zServico, req.body);
  const id = validar(zUuid.optional(), req.body?.id);
  res.status(201).json(
    await noTenant(req, async (trx) => {
      const { id: novo } = await trx.insertInto('servicos').values({ ...(id ? { id } : {}), ...d }).returning('id').executeTakeFirstOrThrow();
      return obter(trx, novo);
    }),
  );
});

// PUT /api/servicos/:id → altera
servicosRotas.put('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const d = validar(zServico, req.body);
  res.json(
    await noTenant(req, async (trx) => {
      const r = await trx.updateTable('servicos').set(d).where('id', '=', id).executeTakeFirst();
      if (!Number(r.numUpdatedRows)) throw naoEncontrado('Serviço não encontrado');
      return obter(trx, id);
    }),
  );
});

const zIds = z.array(zUuid).min(1).max(500);

// PATCH /api/servicos/situacao { ids, ativo } → ativa/inativa em lote
servicosRotas.patch('/situacao', async (req, res) => {
  const { ids, ativo } = validar(z.object({ ids: zIds, ativo: z.boolean() }), req.body);
  const r = await noTenant(req, (trx) => trx.updateTable('servicos').set({ ativo }).where('id', 'in', ids).executeTakeFirst());
  res.json({ alterados: Number(r.numUpdatedRows) });
});

// DELETE /api/servicos { ids } → exclui em lote (as OS que usaram continuam como estão)
servicosRotas.delete('/', async (req, res) => {
  const { ids } = validar(z.object({ ids: zIds }), req.body);
  const r = await noTenant(req, (trx) => trx.deleteFrom('servicos').where('id', 'in', ids).executeTakeFirst());
  res.json({ excluidos: Number(r.numDeletedRows) });
});

// POST /api/servicos/importar { servicos } → traz os que estavam só no navegador (mantém o id; já importados são ignorados)
servicosRotas.post('/importar', async (req, res) => {
  const { servicos } = validar(
    z.object({ servicos: z.array(zServico.extend({ id: zUuid, codigo: z.coerce.number().default(0), descricao: z.string().trim().min(1).transform((s) => s.slice(0, 100)) }).passthrough()).max(5000) }),
    req.body,
  );
  res.json(
    await noTenant(req, async (trx) => {
      let importados = 0;
      // Na ordem do cadastro antigo: o código da empresa segue essa ordem
      for (const { id, codigo: _c, descricao, codigoInterno, tipo, valor, custo, ativo } of [...servicos].sort((a, b) => a.codigo - b.codigo)) {
        if (await trx.selectFrom('servicos').select('id').where('id', '=', id).executeTakeFirst()) continue;
        await trx.insertInto('servicos').values({ id, descricao, codigoInterno: codigoInterno.slice(0, 60), tipo, valor, custo, ativo }).execute();
        importados++;
      }
      return { importados };
    }),
  );
});

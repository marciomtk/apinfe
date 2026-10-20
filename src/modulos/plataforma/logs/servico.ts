import { z } from 'zod';
import type { Trx } from '../../../db/contexto.js';
import { zData, zPaginacao, zUuid } from '../../../core/http.js';

export const zFiltroLogs = zPaginacao.extend({
  /** Período (AAAA-MM-DD, inclusive); vazio = sem limite */
  inicio: zData.optional(),
  fim: zData.optional(),
  usuarioId: zUuid.optional(),
  acao: z.enum(['inclusao', 'alteracao', 'exclusao', 'login', 'login_falhou']).optional(),
  /** Uma tabela ou várias separadas por vírgula (ex.: lancamentos,lancamento_parcelas) */
  entidade: z.string().trim().max(300).optional(),
  tenantId: zUuid.optional(),
  /** Nome do registro, usuário ou login */
  busca: z.string().trim().max(100).optional(),
});

export type FiltroLogs = z.infer<typeof zFiltroLogs>;

/** Logs da área /adm (escopo plataforma), do mais recente para o mais antigo, paginados */
export const listarLogsPlataforma = (trx: Trx, f: FiltroLogs) => listarLogs(trx, f, 'plataforma');

/** Logs do ERP da empresa logada (o RLS só mostra os dela) */
export const listarLogsErp = (trx: Trx, f: FiltroLogs) => listarLogs(trx, { ...f, tenantId: undefined }, 'erp');

async function listarLogs(trx: Trx, f: FiltroLogs, escopo: 'plataforma' | 'erp') {
  let consulta = trx.selectFrom('logs as l').where('l.escopo', '=', escopo);
  // Fim do dia no fuso do Brasil: o período é o que o usuário vê na tela
  if (f.inicio) consulta = consulta.where('l.criadoEm', '>=', new Date(`${f.inicio}T00:00:00-03:00`));
  if (f.fim) consulta = consulta.where('l.criadoEm', '<', new Date(new Date(`${f.fim}T00:00:00-03:00`).getTime() + 86_400_000));
  if (f.usuarioId) consulta = consulta.where('l.usuarioId', '=', f.usuarioId);
  if (f.acao) consulta = consulta.where('l.acao', '=', f.acao);
  if (f.entidade) consulta = consulta.where('l.entidade', 'in', f.entidade.split(',').map((e) => e.trim()).filter(Boolean));
  if (f.tenantId) consulta = consulta.where('l.tenantId', '=', f.tenantId);
  if (f.busca) {
    const termo = `%${f.busca.replace(/[\\%_]/g, '\\$&')}%`;
    consulta = consulta.where((eb) => eb.or([eb('l.registroDescricao', 'ilike', termo), eb('l.usuarioNome', 'ilike', termo), eb('l.usuarioLogin', 'ilike', termo)]));
  }

  const [itens, total] = await Promise.all([
    consulta
      .leftJoin('tenants as t', 't.id', 'l.tenantId')
      .select([
        'l.id',
        'l.criadoEm',
        'l.usuarioId',
        'l.usuarioNome',
        'l.usuarioLogin',
        'l.acao',
        'l.entidade',
        'l.registroId',
        'l.registroDescricao',
        'l.tenantId',
        't.nome as tenantNome',
        'l.antes',
        'l.depois',
      ])
      .orderBy('l.criadoEm', 'desc')
      .orderBy('l.id', 'desc')
      .limit(f.limite)
      .offset((f.pagina - 1) * f.limite)
      .execute(),
    consulta.select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirstOrThrow(),
  ]);

  return {
    itens: itens.map((l) => ({ ...l, criadoEm: l.criadoEm.toISOString(), tenantNome: l.tenantNome ?? '' })),
    total: Number(total.n),
  };
}

import { z } from 'zod';
import type { Trx } from '../../../db/contexto.js';
import { requisicaoInvalida } from '../../../core/erros.js';

/*
 * Comissões da OS. Cada item (serviço ou produto) tem um responsável (usuário). Quando a OS é concluída/faturada,
 * a API grava no item o % do responsável (comissão de serviços ou de produtos, conforme o item) e o valor,
 * sobre o valor do item já com o desconto geral da OS rateado. OS concluída editada depois mantém o % gravado;
 * reaberta ou cancelada, perde a comissão (ao concluir de novo, vale o % atual do usuário).
 */

type Comissao = { percentual: number; valor: number };
export type ItemComissao = {
  id?: string;
  produtoId?: string;
  descricao?: string;
  quantidade?: number;
  valorUnitario?: number;
  responsavelId?: string;
  comissao?: Comissao;
  [k: string]: unknown;
};
type Itens = { servicos?: ItemComissao[]; produtos?: ItemComissao[]; desconto?: number; descontoTipo?: 'valor' | 'percentual' };

const r2 = (v: number) => Math.round(v * 100) / 100;
const valorItem = (i: ItemComissao) => (Number(i.quantidade) || 0) * (Number(i.valorUnitario) || 0);

/** Fração que sobra depois do desconto geral da OS (rateado igualmente entre os itens) */
function fatorDesconto(d: Itens) {
  const bruto = [...(d.servicos ?? []), ...(d.produtos ?? [])].reduce((t, i) => t + valorItem(i), 0);
  if (bruto <= 0) return 0;
  const desconto = d.descontoTipo === 'percentual' ? (bruto * (Number(d.desconto) || 0)) / 100 : Number(d.desconto) || 0;
  return Math.max(0, bruto - desconto) / bruto;
}

/**
 * Devolve os itens com a comissão calculada (OS concluída) ou sem ela (demais situações).
 * `anterior` = dados da OS como estavam gravados, para manter o % das linhas que já tinham comissão.
 */
export async function aplicarComissoes<T extends Record<string, unknown>>(trx: Trx, os: T, concluida: boolean, gravada?: Record<string, unknown>): Promise<T> {
  const d = os as Itens;
  const anterior = gravada as Itens | undefined;
  const limpar = (l?: ItemComissao[]) => l?.map(({ comissao: _c, ...i }) => i);
  if (!concluida) return { ...os, servicos: limpar(d.servicos), produtos: limpar(d.produtos) };

  const ids = [...new Set([...(d.servicos ?? []), ...(d.produtos ?? [])].map((i) => i.responsavelId).filter((x): x is string => !!x))];
  const usuarios = ids.length
    ? await trx.selectFrom('usuarios').select(['id', 'comissaoProdutos', 'comissaoServicos']).where('id', 'in', ids).execute()
    : [];
  const fator = fatorDesconto(d);

  const calcular = (lista: ItemComissao[] | undefined, antes: ItemComissao[] | undefined, tipo: 'produtos' | 'servicos') =>
    lista?.map((item) => {
      const { comissao: _c, ...i } = item;
      const u = usuarios.find((x) => x.id === i.responsavelId);
      if (!u) return i;
      const ja = antes?.find((a) => a.id === i.id && a.responsavelId === i.responsavelId && a.comissao);
      const percentual = ja?.comissao ? ja.comissao.percentual : Number(tipo === 'produtos' ? u.comissaoProdutos : u.comissaoServicos);
      if (!percentual) return i;
      return { ...i, comissao: { percentual, valor: r2((valorItem(i) * fator * percentual) / 100) } };
    });

  return { ...os, servicos: calcular(d.servicos, anterior?.servicos, 'servicos'), produtos: calcular(d.produtos, anterior?.produtos, 'produtos') };
}

/** Usuários que podem ser responsáveis por itens da OS (ativos) */
export function listarResponsaveis(trx: Trx) {
  return trx.selectFrom('usuarios').select(['id', 'nome']).where('ativo', '=', true).orderBy('nome').execute();
}

/* ---------- Relatório ---------- */

const zData = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida');
export const zFiltroComissoes = z.object({ de: zData, ate: zData, usuarioId: z.string().uuid().optional() });

/** Comissões das OS concluídas no período (pela data de conclusão), por responsável, com os itens */
export async function relatorioComissoes(trx: Trx, f: z.infer<typeof zFiltroComissoes>) {
  if (f.de > f.ate) throw requisicaoInvalida('A data inicial é maior que a final', { de: 'Data inicial maior que a final' });
  const ordens = await trx
    .selectFrom('ordensServico')
    .select(['id', 'numero', 'dataConclusao', 'dados'])
    .where('situacao', '=', 'concluida')
    .where('dataConclusao', '>=', f.de)
    .where('dataConclusao', '<=', f.ate)
    .orderBy('dataConclusao')
    .orderBy('numero')
    .execute();
  const usuarios = await trx.selectFrom('usuarios').select(['id', 'nome']).execute();

  type Linha = {
    osId: string;
    osNumero: number;
    data: string;
    cliente: string;
    tipo: 'servico' | 'produto';
    descricao: string;
    produtoId: string | null;
    quantidade: number;
    base: number;
    percentual: number;
    comissao: number;
  };
  const porUsuario = new Map<string, { usuarioId: string; nome: string; baseServicos: number; comissaoServicos: number; baseProdutos: number; comissaoProdutos: number; itens: Linha[] }>();

  for (const os of ordens) {
    const d = os.dados as Itens & { clienteNome?: string };
    const fator = fatorDesconto(d);
    for (const [tipo, lista] of [['servico', d.servicos], ['produto', d.produtos]] as const) {
      for (const i of lista ?? []) {
        if (!i.comissao || !i.responsavelId || (f.usuarioId && i.responsavelId !== f.usuarioId)) continue;
        let g = porUsuario.get(i.responsavelId);
        if (!g) {
          g = { usuarioId: i.responsavelId, nome: usuarios.find((u) => u.id === i.responsavelId)?.nome ?? 'Usuário excluído', baseServicos: 0, comissaoServicos: 0, baseProdutos: 0, comissaoProdutos: 0, itens: [] };
          porUsuario.set(i.responsavelId, g);
        }
        const base = r2(valorItem(i) * fator);
        if (tipo === 'servico') {
          g.baseServicos = r2(g.baseServicos + base);
          g.comissaoServicos = r2(g.comissaoServicos + i.comissao.valor);
        } else {
          g.baseProdutos = r2(g.baseProdutos + base);
          g.comissaoProdutos = r2(g.comissaoProdutos + i.comissao.valor);
        }
        g.itens.push({
          osId: os.id,
          osNumero: os.numero,
          data: String(os.dataConclusao).slice(0, 10),
          cliente: d.clienteNome ?? '',
          tipo,
          descricao: i.descricao ?? '',
          produtoId: i.produtoId || null,
          quantidade: Number(i.quantidade) || 0,
          base,
          percentual: i.comissao.percentual,
          comissao: i.comissao.valor,
        });
      }
    }
  }
  return [...porUsuario.values()].sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
}

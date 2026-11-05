import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Trx } from '../../../db/contexto.js';
import { zData, zTexto } from '../../../core/http.js';
import { rotuloUnidade } from './cadastros.js';
import { dadosDoProduto, zProduto } from './produtos.js';

/*
 * Importação de produtos por planilha (modelo do cadastro de produtos: Nome, Quantidade em estoque, Custo,
 * Preço de venda, Código de barras, Unidade, Categoria, Grupo tributário, NCM, CEST e Classificação tributária (cClassTrib); a
 * planilha do original, com SKU, pesos, estoque máximo/mínimo e origem, também é aceita e essas colunas ficam de fora).
 * O front lê a planilha e manda as linhas em lotes (o progresso da tela); cada lote é uma transação: as linhas
 * válidas viram produtos simples e as inválidas voltam com os problemas, para a planilha de correção.
 *
 * Regras do cadastro mantidas:
 *  - a quantidade em estoque entra por uma movimentação de entrada ("Importação da planilha …"), nunca como saldo solto;
 *  - o custo vai para o custo atual da Precificação (o custo médio só muda pela compra);
 *  - a unidade é obrigatória e precisa estar cadastrada (sigla ou descrição); em branco, "Unidade (UN)";
 *  - a categoria é procurada pelo nome e, se não existir, é criada;
 *  - o grupo tributário (opcional) é procurado pelo nome e precisa estar cadastrado (ex.: "Revenda tributada", que toda empresa já tem);
 *  - o código de barras não pode repetir o de outro produto (nem outra linha da planilha).
 *  - o cClassTrib tem 6 dígitos e, com a tabela nacional sincronizada, precisa existir nela.
 */

const zCelula = z.union([z.string().max(2000), z.number(), z.null()]).optional();

const zLinha = z.object({
  /** Linha na planilha (para a mensagem e a planilha de correção) */
  linha: z.number().int().min(1),
  nome: zCelula,
  quantidade: zCelula,
  custo: zCelula,
  preco: zCelula,
  ean: zCelula,
  unidade: zCelula,
  ncm: zCelula,
  categoria: zCelula,
  cest: zCelula,
  cclasstrib: zCelula,
  grupoTributario: zCelula,
});

export const zImportarProdutos = z.object({
  /** Nome do arquivo (vai na descrição da movimentação de estoque) */
  arquivo: zTexto(200),
  /** Data da movimentação de entrada (hoje, no fuso do usuário) */
  data: zData,
  linhas: z.array(zLinha).min(1, 'A planilha não tem produtos').max(500, 'Envie no máximo 500 linhas por vez'),
});

type Celula = z.infer<typeof zCelula>;

const texto = (v: Celula) => String(v ?? '').replace(/\s+/g, ' ').trim();
const normalizar = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

/** Número da célula: número do Excel ou texto como "1.234,56", "12,5", "12.5" ou "R$ 10,00"; '' = em branco, null = não é número */
function numero(v: Celula): number | '' | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  let t = texto(v).replace(/R\$|\s/g, '');
  if (!t) return '';
  if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
  if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
  return Number(t);
}

/** Só dígitos (o Excel pode ter guardado o código como número: 7891234567890) */
const digitos = (v: Celula) => (typeof v === 'number' ? (Number.isInteger(v) ? String(v) : '') : texto(v));

const COLUNA = {
  nome: 'Nome do produto',
  quantidade: 'Quantidade em estoque',
  custo: 'Custo atual',
  preco: 'Preço de venda',
  ean: 'Código de barras (GTIN/EAN)',
  unidade: 'Unidade de medida',
  ncm: 'NCM',
  cest: 'CEST',
  cclasstrib: 'Classificação tributária (cClassTrib)',
};
const soNumeros = (c: string) => `A coluna ${c} deve conter somente números.`;

export async function importarProdutos(trx: Trx, d: z.infer<typeof zImportarProdutos>) {
  const unidades = await trx.selectFrom('estoqueUnidades').select(['sigla', 'descricao', 'ativo']).execute();
  const categorias = await trx.selectFrom('estoqueCategorias').select(['id', 'nome']).execute();
  const porNomeCategoria = new Map(categorias.map((c) => [normalizar(c.nome), c.id]));
  // Tabela nacional do cClassTrib (vazia = ainda não sincronizada: confere só o formato)
  const grupos = await trx.selectFrom('gruposTributarios').select(['id', 'nome']).execute();
  const porNomeGrupo = new Map(grupos.map((g) => [normalizar(g.nome), g.id]));
  const classTribs = new Set((await trx.selectFrom('cclasstrib').select('codigo').execute()).map((c) => c.codigo));

  // Códigos de barras já usados (produtos e linhas da grade) e os desta remessa
  const eans = d.linhas.map((l) => digitos(l.ean)).filter(Boolean);
  const usados = new Map<string, string>();
  if (eans.length) {
    const ps = await trx.selectFrom('estoqueProdutos').select(['ean', 'nome']).where('ean', 'in', eans).execute();
    const gs = await trx
      .selectFrom('estoqueProdutoGrade as g')
      .innerJoin('estoqueProdutos as p', 'p.id', 'g.produtoId')
      .select(['g.ean', 'p.nome'])
      .where('g.ean', 'in', eans)
      .execute();
    for (const r of [...ps, ...gs]) if (r.ean) usados.set(r.ean, r.nome);
  }
  const naPlanilha = new Map<string, number>();

  /** Unidade pela sigla ("UN"), pela descrição ("Unidade") ou pelo rótulo ("Unidade (UN)"); em branco, a "UN" */
  const unidadeDe = (v: string) => {
    const t = normalizar(v);
    const u = t
      ? unidades.find((x) => normalizar(x.sigla) === t || normalizar(x.descricao) === t || normalizar(rotuloUnidade(x)) === t)
      : (unidades.find((x) => x.sigla === 'UN') ?? unidades.find((x) => normalizar(x.descricao) === 'unidade'));
    return u ? rotuloUnidade(u) : null;
  };

  const erros: { linha: number; mensagens: string[] }[] = [];
  const validas: { linha: number; dados: ReturnType<typeof dadosDoProduto>; quantidade: number; categoria: string }[] = [];

  for (const l of d.linhas) {
    const m: string[] = [];
    const nome = texto(l.nome);
    if (!nome) m.push(`A coluna ${COLUNA.nome} deve ser obrigatoriamente preenchida.`);
    else if (nome.length > 120) m.push(`A coluna ${COLUNA.nome} deve ter no máximo 120 caracteres.`);

    const valor = (campo: 'quantidade' | 'custo' | 'preco') => {
      const n = numero(l[campo]);
      if (n === null) m.push(soNumeros(COLUNA[campo]));
      else if (n !== '' && n < 0) m.push(`A coluna ${COLUNA[campo]} não pode ser negativa.`);
      return typeof n === 'number' && n >= 0 ? n : 0;
    };
    const quantidade = Math.round(valor('quantidade') * 1000) / 1000;
    const custo = Math.round(valor('custo') * 10000) / 10000;
    const preco = Math.round(valor('preco') * 100) / 100;

    const ean = digitos(l.ean);
    if (ean) {
      if (!/^\d+$/.test(ean)) m.push(soNumeros(COLUNA.ean));
      else if (![8, 12, 13, 14].includes(ean.length)) m.push(`A coluna ${COLUNA.ean} deve ter 8, 12, 13 ou 14 dígitos.`);
      else if (usados.has(ean)) m.push(`O código de barras ${ean} já está cadastrado no produto ${usados.get(ean)}.`);
      else if (naPlanilha.has(ean)) m.push(`O código de barras ${ean} se repete na linha ${naPlanilha.get(ean)} da planilha.`);
    }

    const unidadeTexto = texto(l.unidade);
    const unidade = unidadeDe(unidadeTexto);
    if (!unidade)
      m.push(
        unidadeTexto
          ? `A unidade de medida ${unidadeTexto} não está cadastrada. Use a sigla ou o nome de uma unidade cadastrada (ex.: UN ou Unidade).`
          : 'A unidade de medida Unidade (UN) não está cadastrada. Informe a unidade de medida.',
      );

    const ncm = digitos(l.ncm).replace(/\./g, '');
    if (ncm && !/^\d{8}$/.test(ncm)) m.push(`A coluna ${COLUNA.ncm} deve ter 8 dígitos (somente números).`);
    // O Excel guarda o CEST como número e perde o zero da frente (0100200 → 100200)
    const cestDigitos = typeof l.cest === 'number' && digitos(l.cest) ? digitos(l.cest).padStart(7, '0') : digitos(l.cest).replace(/\./g, '');
    if (cestDigitos && !/^\d{7}$/.test(cestDigitos)) m.push(`A coluna ${COLUNA.cest} deve ter sete dígitos (somente números).`);
    const cest = cestDigitos ? `${cestDigitos.slice(0, 2)}.${cestDigitos.slice(2, 5)}.${cestDigitos.slice(5)}` : '';

    // Como o CEST, o Excel guarda o código como número e perde os zeros da frente (000001 → 1)
    const cclasstrib = typeof l.cclasstrib === 'number' && digitos(l.cclasstrib) ? digitos(l.cclasstrib).padStart(6, '0') : digitos(l.cclasstrib).replace(/\./g, '');
    if (cclasstrib && !/^\d{6}$/.test(cclasstrib)) m.push(`A coluna ${COLUNA.cclasstrib} deve ter seis dígitos (somente números).`);
    else if (cclasstrib && classTribs.size && !classTribs.has(cclasstrib)) m.push(`O cClassTrib ${cclasstrib} não existe na tabela nacional de classificação tributária.`);

    const categoria = texto(l.categoria).slice(0, 60);

    const grupoTexto = texto(l.grupoTributario);
    const grupoTributarioId = grupoTexto ? (porNomeGrupo.get(normalizar(grupoTexto)) ?? null) : null;
    if (grupoTexto && !grupoTributarioId) m.push(`O grupo tributário ${grupoTexto} não está cadastrado. Use o nome de um grupo cadastrado (ex.: Revenda tributada).`);

    if (m.length) {
      erros.push({ linha: l.linha, mensagens: m });
      continue;
    }
    if (ean) naPlanilha.set(ean, l.linha);
    const produto = zProduto.parse({
      nome,
      formato: 'simples',
      valor: preco,
      ean,
      unidade,
      ncm,
      cest,
      cclasstrib,
      grupoTributarioId,
      // Com custo, a Precificação abre no markup com o preço digitado (o markup sai do custo e do preço)
      custoAtual: custo || null,
      metodoPreco: custo ? 'markup' : null,
    });
    validas.push({ linha: l.linha, dados: dadosDoProduto(produto), quantidade, categoria });
  }

  // Categorias que não existem são criadas (uma vez cada)
  for (const v of validas) {
    if (!v.categoria) continue;
    const chave = normalizar(v.categoria);
    if (!porNomeCategoria.has(chave)) {
      const c = await trx.insertInto('estoqueCategorias').values({ nome: v.categoria, ativo: true }).returning('id').executeTakeFirstOrThrow();
      porNomeCategoria.set(chave, c.id);
    }
  }

  if (validas.length) {
    // O saldo é o da movimentação de entrada gravada junto (a origem do estoque)
    // Id gerado aqui: a movimentação liga cada produto sem depender da ordem do returning
    const novos = validas.map((v) => ({ ...v, id: randomUUID() }));
    await trx
      .insertInto('estoqueProdutos')
      .values(novos.map((v) => ({ ...v.dados, id: v.id, categoriaId: v.categoria ? porNomeCategoria.get(normalizar(v.categoria))! : null, estoque: v.quantidade })))
      .execute();
    const comSaldo = novos.filter((v) => v.quantidade > 0).map((v) => ({ produtoId: v.id, quantidade: v.quantidade }));
    if (comSaldo.length) {
      const grupoId = randomUUID();
      const descricao = `Importação da planilha${d.arquivo ? ` ${d.arquivo}` : ''}`.slice(0, 1000);
      await trx
        .insertInto('estoqueMovimentacoes')
        .values(comSaldo.map((v) => ({ grupoId, data: d.data, descricao, tipo: 'entrada', produtoId: v.produtoId, gradeId: null, quantidade: v.quantidade })))
        .execute();
    }
  }

  return { importados: validas.length, erros };
}

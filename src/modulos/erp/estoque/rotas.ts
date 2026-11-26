import { Router } from 'express';
import { z } from 'zod';
import { noTenant, validar, zUuid } from '../../../core/http.js';
import { criarConversao, excluirNome, excluirUnidade, listarConversoes, listarNomes, listarUnidades, paginarNomes, paginarUnidades, salvarNome, salvarUnidade, zCategoria, zConversaoEmpresa, zFiltroNomes, zFiltroUnidades, zUnidade } from './cadastros.js';
import { excluirVariacao, listarVariacoes, paginarVariacoes, salvarVariacao, zFiltroVariacoes, zVariacao } from './variacoes.js';
import { excluirModelo, listarModelos, salvarModelo, zModeloEtiqueta } from './etiquetas.js';
import { editarMovimentacao, excluirMovimentacao, importarMovimentacoes, listarMovimentacoes, registrarMovimentacao, zImportar, zMovimentacao } from './movimentacoes.js';
import { importarProdutos, zImportarProdutos } from './importarProdutos.js';
import { extratoDoProduto, zFiltroExtrato } from './extrato.js';
import { atualizarParcial, atualizarPrecos, atualizarSaldos, buscarProdutosPdv, definirAtivo, excluirProdutos, listarProdutos, listarProdutosPagina, produtoDaEtiqueta, proximoCodigoBalanca, zEtiquetaProduto, salvarProduto, zFiltroProdutos, zPrecos, zProduto, zProdutoParcial, zBuscaPdv, zIdsConsulta, zSaldos } from './produtos.js';

const zIds = z.object({ ids: z.array(zUuid).min(1, 'Informe os produtos').max(1000) });

/** /api/estoque — categorias, marcas, unidades de medida e variações (cadastros que os produtos usam) */
export const estoqueRotas = Router();

for (const [caminho, tabela] of [
  ['categorias', 'estoqueCategorias'],
  ['marcas', 'estoqueMarcas'],
] as const) {
  estoqueRotas.get(`/${caminho}`, async (req, res) => {
    res.json(await noTenant(req, (trx) => listarNomes(trx, tabela)));
  });
  // GET /api/estoque/marcas/pagina?busca=&aba=ativo|inativo|todos&pagina=1&limite=10&ordem=nome|situacao&direcao=asc
  estoqueRotas.get(`/${caminho}/pagina`, async (req, res) => {
    const f = validar(zFiltroNomes, req.query);
    res.json(await noTenant(req, (trx) => paginarNomes(trx, tabela, f)));
  });
  estoqueRotas.post(`/${caminho}`, async (req, res) => {
    const d = validar(zCategoria, req.body);
    res.status(201).json(await noTenant(req, (trx) => salvarNome(trx, tabela, null, d)));
  });
  estoqueRotas.put(`/${caminho}/:id`, async (req, res) => {
    const id = validar(zUuid, req.params.id);
    const d = validar(zCategoria, req.body);
    res.json(await noTenant(req, (trx) => salvarNome(trx, tabela, id, d)));
  });
  estoqueRotas.delete(`/${caminho}/:id`, async (req, res) => {
    const id = validar(zUuid, req.params.id);
    await noTenant(req, (trx) => excluirNome(trx, tabela, id));
    res.sendStatus(204);
  });
}

estoqueRotas.get('/unidades', async (req, res) => {
  res.json(await noTenant(req, listarUnidades));
});
// GET /api/estoque/unidades/pagina?busca=&aba=&pagina=&limite=&ordem=sigla|descricao|situacao&direcao=
estoqueRotas.get('/unidades/pagina', async (req, res) => {
  const f = validar(zFiltroUnidades, req.query);
  res.json(await noTenant(req, (trx) => paginarUnidades(trx, f)));
});
estoqueRotas.post('/unidades', async (req, res) => {
  const d = validar(zUnidade, req.body);
  res.status(201).json(await noTenant(req, (trx) => salvarUnidade(trx, null, d)));
});
estoqueRotas.put('/unidades/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const d = validar(zUnidade, req.body);
  res.json(await noTenant(req, (trx) => salvarUnidade(trx, id, d)));
});
estoqueRotas.delete('/unidades/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await noTenant(req, (trx) => excluirUnidade(trx, id));
  res.sendStatus(204);
});

/** Conversões de unidade da empresa (o combo da compra lista todas) */
estoqueRotas.get('/conversoes', async (req, res) => {
  res.json(await noTenant(req, listarConversoes));
});
estoqueRotas.post('/conversoes', async (req, res) => {
  const d = validar(zConversaoEmpresa, req.body);
  res.status(201).json(await noTenant(req, (trx) => criarConversao(trx, d)));
});

estoqueRotas.get('/variacoes', async (req, res) => {
  res.json(await noTenant(req, listarVariacoes));
});
// GET /api/estoque/variacoes/pagina?busca=&pagina=&limite=&ordem=descricao|produtos&direcao=
estoqueRotas.get('/variacoes/pagina', async (req, res) => {
  const f = validar(zFiltroVariacoes, req.query);
  res.json(await noTenant(req, (trx) => paginarVariacoes(trx, f)));
});
estoqueRotas.post('/variacoes', async (req, res) => {
  const d = validar(zVariacao, req.body);
  res.status(201).json(await noTenant(req, (trx) => salvarVariacao(trx, null, d)));
});
estoqueRotas.put('/variacoes/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const d = validar(zVariacao, req.body);
  res.json(await noTenant(req, (trx) => salvarVariacao(trx, id, d)));
});
estoqueRotas.delete('/variacoes/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await noTenant(req, (trx) => excluirVariacao(trx, id));
  res.sendStatus(204);
});

// Movimentações manuais (entrada/saída de quantidade por produto; o custo médio só muda pela compra): aplicam o efeito no saldo e
// devolvem { movimentacoes, produtos } (os produtos alterados, para a tela atualizar o saldo)
estoqueRotas.get('/movimentacoes', async (req, res) => {
  res.json(await noTenant(req, (trx) => listarMovimentacoes(trx)));
});
estoqueRotas.post('/movimentacoes', async (req, res) => {
  const d = validar(zMovimentacao, req.body);
  res.status(201).json(await noTenant(req, (trx) => registrarMovimentacao(trx, d)));
});
// Registro das que ficavam só no navegador (o saldo não muda: já foi aplicado na época)
estoqueRotas.post('/movimentacoes/importar', async (req, res) => {
  const { movimentacoes } = validar(zImportar, req.body);
  res.json(await noTenant(req, (trx) => importarMovimentacoes(trx, movimentacoes)));
});
// Editar e excluir valem para a movimentação inteira (o grupo de produtos lançados juntos)
estoqueRotas.put('/movimentacoes/:grupoId', async (req, res) => {
  const grupoId = validar(zUuid, req.params.grupoId);
  const d = validar(zMovimentacao, req.body);
  res.json(await noTenant(req, (trx) => editarMovimentacao(trx, grupoId, d)));
});
estoqueRotas.delete('/movimentacoes/:grupoId', async (req, res) => {
  const grupoId = validar(zUuid, req.params.grupoId);
  res.json(await noTenant(req, (trx) => excluirMovimentacao(trx, grupoId)));
});

// Extrato de estoque de um produto (Histórico de movimentações): compras, vendas, OS e movimentações, com o saldo
// depois de cada uma. GET /api/estoque/extrato?produtoId=&gradeId=&de=&ate=&tipo=todos|entrada|saida&pagina=&limite=
// → { itens, total, pagina, limite, contagens: { todos, entrada, saida }, resumo: { saldoInicial, entradas, saidas, saldoFinal, saldoAtual } }
estoqueRotas.get('/extrato', async (req, res) => {
  const f = validar(zFiltroExtrato, req.query);
  res.json(await noTenant(req, (trx) => extratoDoProduto(trx, f)));
});

// Modelos de etiqueta de produto (folha, etiqueta e o desenho dos campos)
estoqueRotas.get('/etiquetas-modelos', async (req, res) => {
  res.json(await noTenant(req, listarModelos));
});
estoqueRotas.post('/etiquetas-modelos', async (req, res) => {
  const d = validar(zModeloEtiqueta, req.body);
  res.status(201).json(await noTenant(req, (trx) => salvarModelo(trx, null, d)));
});
estoqueRotas.put('/etiquetas-modelos/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const d = validar(zModeloEtiqueta, req.body);
  res.json(await noTenant(req, (trx) => salvarModelo(trx, id, d)));
});
estoqueRotas.delete('/etiquetas-modelos/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await noTenant(req, (trx) => excluirModelo(trx, id));
  res.sendStatus(204);
});

/** /api/produtos — produtos da empresa */
export const produtosRotas = Router();

// GET /api/produtos → todos; ?ids=a,b,c → só esses (PDV: itens do carrinho, insumos da ficha, componentes do kit)
produtosRotas.get('/', async (req, res) => {
  const { ids } = validar(zIdsConsulta, req.query);
  res.json(await noTenant(req, (trx) => listarProdutos(trx, ids)));
});

// GET /api/produtos/pdv?busca=&limite=8 → { itens, componentes }: busca da frente de caixa (código/EAN exato primeiro)
produtosRotas.get('/pdv', async (req, res) => {
  const f = validar(zBuscaPdv, req.query);
  res.json(await noTenant(req, (trx) => buscarProdutosPdv(trx, f)));
});

// GET /api/produtos/balanca/etiqueta?campo=codigo-balanca|codigo&codigo=15 → o produto (ativo) da etiqueta, ou null
produtosRotas.get('/balanca/etiqueta', async (req, res) => {
  const f = validar(zEtiquetaProduto, req.query);
  res.json(await noTenant(req, (trx) => produtoDaEtiqueta(trx, f)));
});

// GET /api/produtos/balanca/proximo-codigo → { codigo }: o maior código de balança da empresa + 1
produtosRotas.get('/balanca/proximo-codigo', async (req, res) => {
  res.json(await noTenant(req, (trx) => proximoCodigoBalanca(trx)));
});

// GET /api/produtos/pagina?busca=&aba=todos|simples|...&formato=kit,simples&status=ativo&pagina=1&limite=10&ordem=nome&direcao=asc
produtosRotas.get('/pagina', async (req, res) => {
  const filtro = validar(zFiltroProdutos, req.query);
  res.json(await noTenant(req, (trx) => listarProdutosPagina(trx, filtro)));
});

// Cadastro e edição devolvem o produto e as variações dele (produtos filhos)
produtosRotas.post('/', async (req, res) => {
  const d = validar(zProduto, req.body);
  res.status(201).json(await noTenant(req, (trx) => salvarProduto(trx, null, d)));
});

// Saldo e custos das compras: [{ id, estoque (+/-), custoMedio?, custoUltimaCompra? }]. Só sem o extrato (0097): com
// ele, a compra e a OS lançam o estoque no servidor e esta rota responde 410 (tela aberta antes da atualização)
produtosRotas.post('/saldos', async (req, res) => {
  const itens = validar(zSaldos, req.body);
  res.json(await noTenant(req, (trx) => atualizarSaldos(trx, itens)));
});

// Atualizar preço de venda em lote: [{ id, gradeId?, valor, custoAtual?, metodoPreco?, markup?, margemDesejada?, valorManual? }]
produtosRotas.post('/precos', async (req, res) => {
  const itens = validar(zPrecos, req.body);
  res.json(await noTenant(req, (trx) => atualizarPrecos(trx, itens)));
});

produtosRotas.post('/ativo', async (req, res) => {
  const { ids, ativo } = validar(zIds.extend({ ativo: z.boolean() }), req.body);
  await noTenant(req, (trx) => definirAtivo(trx, ids, ativo));
  res.sendStatus(204);
});

// Importação por planilha (um lote de linhas por vez): cria as válidas e devolve { importados, erros: [{ linha, mensagens }] }
produtosRotas.post('/importar', async (req, res) => {
  const d = validar(zImportarProdutos, req.body);
  res.json(await noTenant(req, (trx) => importarProdutos(trx, d)));
});

// Exclusão em lote: devolve os ids removidos (com as variações)
produtosRotas.post('/excluir', async (req, res) => {
  const { ids } = validar(zIds, req.body);
  res.json({ removidos: await noTenant(req, (trx) => excluirProdutos(trx, ids)) });
});

produtosRotas.put('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const d = validar(zProduto, req.body);
  res.json(await noTenant(req, (trx) => salvarProduto(trx, id, d)));
});

produtosRotas.patch('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const validado = validar(zProdutoParcial, req.body);
  // Só os campos enviados: o .partial() ainda aplica os padrões (conversoes: [], conversaoAtiva: false) e,
  // sem este filtro, gravar só o vínculo com o fornecedor apagava as conversões do produto
  const enviados = typeof req.body === 'object' && req.body ? req.body : {};
  const d = Object.fromEntries(Object.entries(validado).filter(([k]) => k in enviados)) as typeof validado;
  res.json(await noTenant(req, (trx) => atualizarParcial(trx, id, d)));
});

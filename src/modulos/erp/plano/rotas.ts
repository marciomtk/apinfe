import { Router } from 'express';
import { recursosPorPlano } from '../../plataforma/catalogo/servico.js';
import { atualizarPendentesDoTenant, simularPagamentoStage, situacaoAtual } from '../../plataforma/cora/servico.js';
import { noTenant, validar, zUuid } from '../../../core/http.js';

/**
 * /api/plano — "Plano e faturamento" do ERP: o contrato da empresa logada e os planos do mesmo produto
 * (com os recursos de cada um), para montar os cards. Só leitura: a troca de plano é feita pela revenda.
 */
export const planoRotas = Router();

// GET /api/plano → { produto, contrato, planos, recursos, usuariosAtivos }
planoRotas.get('/', async (req, res) => {
  res.json(
    await noTenant(req, async (trx) => {
      const usuarios = await trx.selectFrom('usuarios').select((eb) => eb.fn.countAll<string>().as('n')).where('ativo', '=', true).executeTakeFirst();
      const usuariosAtivos = Number(usuarios?.n ?? 0);

      // O RLS só deixa ver os contratos da própria empresa; vale o mais recente
      const contrato = await trx
        .selectFrom('contratos')
        .select(['planoId', 'produtoId', 'valor', 'dataInicio', 'dataVencimento', 'diaCobranca'])
        .orderBy('dataInicio', 'desc')
        .executeTakeFirst();
      if (!contrato) return { produto: null, contrato: null, planos: [], recursos: [], usuariosAtivos };

      const produto = await trx.selectFrom('produtos').select(['id', 'nome']).where('id', '=', contrato.produtoId).executeTakeFirst();
      // Planos ativos do produto (e o atual, mesmo se inativado depois)
      const planos = await trx
        .selectFrom('planos')
        .select(['id', 'nome', 'descricao', 'valor', 'periodicidade', 'limiteUsuarios', 'destaque', 'ordem'])
        .where('produtoId', '=', contrato.produtoId)
        .where((eb) => eb.or([eb('ativo', '=', true), eb('id', '=', contrato.planoId)]))
        .orderBy('ordem')
        .orderBy('valor')
        .execute();
      const recursos = await trx
        .selectFrom('recursos')
        .select(['id', 'nome', 'descricao'])
        .where('produtoId', '=', contrato.produtoId)
        .where('ativo', '=', true)
        .orderBy('ordem')
        .orderBy('nome')
        .execute();
      const ativos = new Set(recursos.map((r) => r.id));
      const porPlano = await recursosPorPlano(trx, planos.map((p) => p.id));

      return {
        produto: produto ?? null,
        contrato: { ...contrato, valor: Number(contrato.valor) },
        planos: planos.map((p) => ({ ...p, valor: Number(p.valor), recursos: (porPlano.get(p.id) ?? []).filter((id) => ativos.has(id)) })),
        recursos,
        usuariosAtivos,
      };
    }),
  );
});

// GET /api/plano/cobrancas → mensalidades da empresa logada (o RLS só deixa ver as dela)
planoRotas.get('/cobrancas', async (req, res) => {
  // Sem webhook, o cliente também vê o pagamento: confere os pendentes na Cora antes de listar
  if (req.usuario?.escopo === 'tenant') await atualizarPendentesDoTenant(req.usuario.tenantId);
  const lista = await noTenant(req, (trx) =>
    trx
      .selectFrom('cobrancas')
      .select(['id', 'codigo', 'descricao', 'valor', 'vencimento', 'situacao', 'urlBoleto', 'linhaDigitavel', 'pixCopiaCola', 'valorPago', 'pagoEm', 'criadoEm', 'ambiente'])
      .orderBy('vencimento', 'desc')
      .execute(),
  );
  res.json(lista.map((c) => ({ ...c, codigo: Number(c.codigo), valor: Number(c.valor), valorPago: c.valorPago == null ? null : Number(c.valorPago) })));
});

// POST /api/plano/cobrancas/:id/simular-pagamento → teste (só boletos de stage); o RLS garante que é da empresa logada
planoRotas.post('/cobrancas/:id/simular-pagamento', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  res.json(
    await simularPagamentoStage(() =>
      noTenant(req, (trx) => trx.selectFrom('cobrancas').select(['gatewayId', 'ambiente', 'situacao']).where('id', '=', id).executeTakeFirst()),
    ),
  );
});

// GET /api/plano/cobrancas/:id/situacao → situação atual (a janela do Pix chama enquanto aguarda o pagamento)
planoRotas.get('/cobrancas/:id/situacao', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  res.json(
    await situacaoAtual(
      () => noTenant(req, (trx) => trx.selectFrom('cobrancas').select(['gatewayId', 'ambiente', 'situacao']).where('id', '=', id).executeTakeFirst()),
      () => noTenant(req, (trx) => trx.selectFrom('cobrancas').select(['situacao', 'valorPago', 'pagoEm']).where('id', '=', id).executeTakeFirst()),
    ),
  );
});

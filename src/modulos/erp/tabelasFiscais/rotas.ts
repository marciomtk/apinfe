import { Router } from 'express';
import { z } from 'zod';
import { sql } from 'kysely';
import { noTenant, validar } from '../../../core/http.js';
import { naoAutenticado } from '../../../core/erros.js';

/**
 * /api/tabelas-fiscais — consulta (só leitura) das tabelas compartilhadas por todas as empresas:
 * IBPT por UF, cClassTrib, CFOP, CSOSN, CSTs e CEST. A atualização é feita pela plataforma (/adm → Ferramentas).
 */
export const tabelasFiscaisErpRotas = Router();

// GET /api/tabelas-fiscais/ibpt → itens da UF do cadastro da empresa (a mesma usada na emissão das notas)
tabelasFiscaisErpRotas.get('/ibpt', async (req, res) => {
  const u = req.usuario;
  if (!u || u.escopo !== 'tenant') throw naoAutenticado();
  res.json(
    await noTenant(req, async (trx) => {
      const empresa = await trx.selectFrom('tenants').select('uf').where('id', '=', u.tenantId).executeTakeFirst();
      const uf = (empresa?.uf ?? '').toUpperCase();
      const sinc = uf
        ? await trx.selectFrom('tabelasFiscaisSinc').select(['versao', 'total', 'vigenciaFim', 'sincronizadoEm']).where('tabela', '=', 'ibpt').where('uf', '=', uf).executeTakeFirst()
        : undefined;
      const itens = uf
        ? await trx
            .selectFrom('ibpt')
            .select(['codigo', 'ex', 'tipo', 'descricao', 'nacionalFederal', 'importadosFederal', 'estadual', 'municipal', 'vigenciaInicio', 'vigenciaFim'])
            .where('uf', '=', uf)
            .orderBy('tipo')
            .orderBy('codigo')
            .orderBy('ex')
            .execute()
        : [];
      return {
        uf,
        versao: sinc?.versao ?? '',
        vigenciaFim: sinc?.vigenciaFim ?? null,
        sincronizadoEm: sinc?.sincronizadoEm ?? null,
        itens: itens.map((i) => ({
          ...i,
          nacionalFederal: Number(i.nacionalFederal),
          importadosFederal: Number(i.importadosFederal),
          estadual: Number(i.estadual),
          municipal: Number(i.municipal),
        })),
      };
    }),
  );
});

const zConsultaCodigos = z.object({
  tabela: z.enum(['cfop', 'csosn', 'cst_icms', 'cst_ipi', 'cst_pis', 'cst_cofins']),
  /** saida/entrada: também traz os códigos usados nos dois sentidos */
  uso: z.enum(['entrada', 'saida']).optional(),
  /** Por padrão só os vigentes hoje; 'true' inclui os encerrados (ex.: para exibir uma nota antiga) */
  todos: z.enum(['true', 'false']).optional(),
});

/**
 * GET /api/tabelas-fiscais/codigos/:tabela?uso=saida — CFOP, CSOSN e CSTs para os combos do ERP
 * (ex.: /codigos/cst_pis?uso=saida). Sempre um código por linha: o da vigência mais recente.
 */
tabelasFiscaisErpRotas.get('/codigos/:tabela', async (req, res) => {
  const q = validar(zConsultaCodigos, { ...req.query, tabela: req.params.tabela });
  const linhas = await noTenant(req, (trx) =>
    trx
      .selectFrom('codigosFiscais')
      .select(['codigo', 'descricao', 'uso', 'vigenciaInicio', 'vigenciaFim'])
      .where('tabela', '=', q.tabela)
      .$if(!!q.uso, (b) => b.where('uso', 'in', [q.uso!, 'ambos']))
      .$if(q.todos !== 'true', (b) => b.where('vigenciaInicio', '<=', sql<string>`current_date`).where((eb) => eb.or([eb('vigenciaFim', 'is', null), eb('vigenciaFim', '>=', sql<string>`current_date`)])))
      .orderBy('codigo')
      .orderBy('vigenciaInicio', 'desc')
      .execute(),
  );
  const vistos = new Set<string>();
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.json(linhas.filter((l) => !vistos.has(l.codigo) && vistos.add(l.codigo)));
});

// GET /api/tabelas-fiscais/cclasstrib → todas as classificações (≈200)
tabelasFiscaisErpRotas.get('/cclasstrib', async (req, res) => {
  res.json(
    await noTenant(req, async (trx) => {
      const sinc = await trx.selectFrom('tabelasFiscaisSinc').select(['total', 'sincronizadoEm']).where('tabela', '=', 'cclasstrib').where('uf', '=', '').executeTakeFirst();
      const itens = await trx
        .selectFrom('cclasstrib')
        .select(['codigo', 'cst', 'descricaoCst', 'descricao', 'pRedIbs', 'pRedCbs', 'tipoAliquota', 'indNfe', 'indNfce', 'inicioVigencia', 'fimVigencia', 'link'])
        .orderBy('codigo')
        .execute();
      return {
        sincronizadoEm: sinc?.sincronizadoEm ?? null,
        itens: itens.map((i) => ({ ...i, pRedIbs: Number(i.pRedIbs), pRedCbs: Number(i.pRedCbs) })),
      };
    }),
  );
});

/**
 * GET /api/tabelas-fiscais/cest → todos os CEST (≈1.000), para o combo do produto: a tela ordena e sugere pelo NCM.
 * ncms são os NCM/SH do convênio (só dígitos; podem ser prefixos: "3917" vale para todo NCM que começa por 3917).
 */
tabelasFiscaisErpRotas.get('/cest', async (req, res) => {
  const itens = await noTenant(req, (trx) => trx.selectFrom('cest').select(['codigo', 'segmento', 'descricao', 'ncms']).orderBy('codigo').execute());
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.json(itens);
});

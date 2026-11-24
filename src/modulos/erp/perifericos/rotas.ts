import { Router } from 'express';
import { z } from 'zod';
import { exigirAdministrador } from '../../../core/auth/middleware.js';
import { conflito, naoEncontrado } from '../../../core/erros.js';
import { noTenant, validar, zObrigatorio, zTexto, zUuid } from '../../../core/http.js';
import type { Trx } from '../../../db/contexto.js';

/**
 * /api/perifericos — periféricos da empresa (Mais configurações → Periféricos).
 *  * Etiqueta da balança: como ler o EAN-13 que a balança imprime (o que está na barra — preço ou peso —, o campo
 *    do produto que o código indica e a posição/tamanho do código e do valor). Uma por empresa; sem ela, o padrão.
 *  * Balanças: várias, de modelos diferentes (nome, modelo, pasta dos arquivos e pasta do software da balança).
 * Todos leem (o PDV usa a etiqueta); só o administrador altera. Antes da migração 0095, a leitura devolve o
 * padrão / lista vazia e gravar avisa que falta a atualização do banco.
 */
export const perifericosRotas = Router();

const semTabela = (e: unknown) => (e as { code?: string }).code === '42P01' && /configuracao_etiqueta_balanca|balancas/.test(String((e as Error).message));
const faltaMigracao = () => conflito('Os periféricos ainda não estão disponíveis: falta aplicar a atualização do banco (migração 0095).');
/** Sem a tabela (migração 0095 não aplicada): devolve o padrão informado; sem padrão, avisa que falta a migração */
async function semMigracao<T>(p: Promise<T>, ...padrao: [T] | []): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (!semTabela(e)) throw e;
    if (!padrao.length) throw faltaMigracao();
    return padrao[0] as T;
  }
}

/* ---------- Etiqueta da balança ---------- */

export const ETIQUETA_PADRAO = { prefixo: '2', conteudo: 'preco' as const, campo: 'codigo-balanca' as const, posicaoCodigo: 2, tamanhoCodigo: 6, posicaoValor: 8, tamanhoValor: 5 };

const zPosicao = z.number({ error: 'Informe a posição' }).int('Só números inteiros').min(1, 'Começa na posição 1').max(12, 'Até a posição 12 (a 13ª é o dígito verificador)');
const zEtiqueta = z
  .object({
    prefixo: z.string().trim().regex(/^\d{1,2}$/, 'Um ou dois dígitos (normalmente 2)'),
    conteudo: z.enum(['preco', 'peso']),
    campo: z.enum(['codigo-balanca', 'codigo']),
    posicaoCodigo: zPosicao,
    tamanhoCodigo: z.number({ error: 'Informe o tamanho' }).int('Só números inteiros').min(1, 'Ao menos 1 dígito').max(8, 'Até 8 dígitos'),
    posicaoValor: zPosicao,
    tamanhoValor: z.number({ error: 'Informe o tamanho' }).int('Só números inteiros').min(1, 'Ao menos 1 dígito').max(7, 'Até 7 dígitos'),
  })
  .superRefine((d, ctx) => {
    const fimCodigo = d.posicaoCodigo + d.tamanhoCodigo - 1;
    const fimValor = d.posicaoValor + d.tamanhoValor - 1;
    if (fimCodigo > 12) ctx.addIssue({ code: 'custom', path: ['tamanhoCodigo'], message: `O código terminaria na posição ${fimCodigo}: vai só até a 12` });
    if (fimValor > 12) ctx.addIssue({ code: 'custom', path: ['tamanhoValor'], message: `O valor terminaria na posição ${fimValor}: vai só até a 12` });
    if (d.posicaoCodigo <= fimValor && d.posicaoValor <= fimCodigo) ctx.addIssue({ code: 'custom', path: ['posicaoValor'], message: 'O valor não pode ocupar as mesmas posições do código' });
    if (d.posicaoCodigo <= d.prefixo.length || d.posicaoValor <= d.prefixo.length)
      ctx.addIssue({ code: 'custom', path: ['posicaoCodigo'], message: `As posições 1 a ${d.prefixo.length} são do início da etiqueta (${d.prefixo})` });
  });
export type ConfigEtiquetaBalanca = z.infer<typeof zEtiqueta>;

const COLUNAS_ETIQUETA = ['prefixo', 'conteudo', 'campo', 'posicaoCodigo', 'tamanhoCodigo', 'posicaoValor', 'tamanhoValor'] as const;
export async function lerEtiquetaBalanca(trx: Trx): Promise<ConfigEtiquetaBalanca & { configurada: boolean }> {
  const c = await semMigracao(trx.selectFrom('configuracaoEtiquetaBalanca').select(COLUNAS_ETIQUETA).executeTakeFirst(), undefined);
  return c ? { ...c, configurada: true } : { ...ETIQUETA_PADRAO, configurada: false };
}

perifericosRotas.get('/etiqueta-balanca', async (req, res) => {
  res.json(await noTenant(req, lerEtiquetaBalanca));
});

perifericosRotas.put('/etiqueta-balanca', exigirAdministrador, async (req, res) => {
  const d = validar(zEtiqueta, req.body);
  res.json(
    await noTenant(req, async (trx) => {
      await semMigracao(
        trx
          .insertInto('configuracaoEtiquetaBalanca')
          .values(d)
          .onConflict((oc) => oc.column('tenantId').doUpdateSet(d))
          .execute(),
      );
      return lerEtiquetaBalanca(trx);
    }),
  );
});

/* ---------- Balanças ---------- */

export const MODELOS_BALANCA = ['toledo-mgv', 'filizola', 'urano', 'elgin', 'ramuza', 'outro'] as const;
const zBalanca = z.object({
  nome: zObrigatorio(60),
  modelo: z.enum(MODELOS_BALANCA, { error: 'Escolha o modelo' }),
  diretorioArquivos: zTexto(260),
  diretorioSoftware: zTexto(260),
  ativo: z.boolean().default(true),
});

const COLUNAS_BALANCA = ['id', 'codigo', 'nome', 'modelo', 'diretorioArquivos', 'diretorioSoftware', 'ativo'] as const;
const paraBalanca = <T extends { codigo: unknown }>(b: T) => ({ ...b, codigo: Number(b.codigo) });
const listarBalancas = async (trx: Trx) => (await semMigracao(trx.selectFrom('balancas').select(COLUNAS_BALANCA).orderBy('codigo').execute(), [])).map(paraBalanca);

/** Nome repetido na empresa (sem diferenciar maiúsculas) não vale: fica ambíguo na hora de escolher a balança */
async function conferirNome(trx: Trx, nome: string, id: string | null) {
  const outra = await semMigracao(
    trx
      .selectFrom('balancas')
      .select('id')
      .where((eb) => eb(eb.fn('lower', ['nome']), '=', nome.toLowerCase()))
      .$if(!!id, (q) => q.where('id', '<>', id!))
      .executeTakeFirst(),
  );
  if (outra) throw conflito(`Já existe uma balança com o nome "${nome}"`, { nome: 'Nome já usado em outra balança' });
}

perifericosRotas.get('/balancas', async (req, res) => {
  res.json(await noTenant(req, listarBalancas));
});

perifericosRotas.post('/balancas', exigirAdministrador, async (req, res) => {
  const d = validar(zBalanca, req.body);
  res.status(201).json(
    await noTenant(req, async (trx) => {
      await conferirNome(trx, d.nome, null);
      return paraBalanca(await trx.insertInto('balancas').values(d).returning(COLUNAS_BALANCA).executeTakeFirstOrThrow());
    }),
  );
});

perifericosRotas.put('/balancas/:id', exigirAdministrador, async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const d = validar(zBalanca, req.body);
  res.json(
    await noTenant(req, async (trx) => {
      await conferirNome(trx, d.nome, id);
      const b = await trx.updateTable('balancas').set(d).where('id', '=', id).returning(COLUNAS_BALANCA).executeTakeFirst();
      if (!b) throw naoEncontrado('Balança não encontrada');
      return paraBalanca(b);
    }),
  );
});

perifericosRotas.delete('/balancas/:id', exigirAdministrador, async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await noTenant(req, async (trx) => {
    const r = await semMigracao(trx.deleteFrom('balancas').where('id', '=', id).executeTakeFirst());
    if (!r.numDeletedRows) throw naoEncontrado('Balança não encontrada');
  });
  res.status(204).end();
});

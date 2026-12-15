import { randomUUID } from 'node:crypto';
/*
 * Teste de ponta a ponta da API: sobe o app numa porta livre e percorre os fluxos principais
 * (login, catálogo, tenants, e-mails, permissões do operador, "Esqueci minha senha", isolamento entre tenants).
 * GRAVA DADOS: só roda com banco local e recém-migrado (ADM_SENHA_INICIAL=admin123).
 *   npm run teste:api
 */
import { env } from '../config/env.js';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { criarApp } from '../app.js';
import { verificarIsolamento } from '../db/contexto.js';
import { pool } from '../db/conexao.js';
import { emailsEmConsole } from '../core/email/enviar.js';

if (env.EMAIL_MODO !== 'console') {
  console.error('Rode com EMAIL_MODO=console (o teste não envia e-mails de verdade).');
  process.exit(1);
}
if (env.EMAIL_MODO !== 'console') {
  console.error('Rode com EMAIL_MODO=console (o teste não envia e-mails de verdade).');
  process.exit(1);
}
const host = new URL(env.DATABASE_URL).hostname;
if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
  console.error(`Recusado: o teste grava dados e o banco (${host}) não é local.`);
  process.exit(1);
}

await verificarIsolamento();
const servidor = criarApp().listen(0);
await new Promise((r) => servidor.once('listening', r));
const base = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}/api`;

async function chamar(metodo: string, rota: string, token?: string, corpo?: unknown) {
  const r = await fetch(base + rota, {
    method: metodo,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  const texto = await r.text();
  return { status: r.status, corpo: texto ? JSON.parse(texto) : null };
}

let ok = 0;
async function passo(nome: string, fn: () => Promise<void>) {
  await fn();
  ok++;
  console.log(`✓ ${nome}`);
}

try {
  let master = '';
  await passo('login do master na plataforma', async () => {
    const r = await chamar('POST', '/plataforma/auth/login', undefined, { usuario: 'admin', senha: 'admin123' });
    assert.equal(r.status, 200, JSON.stringify(r.corpo));
    master = r.corpo.token;
  });

  await passo('senha errada → 401', async () => {
    const r = await chamar('POST', '/plataforma/auth/login', undefined, { usuario: 'admin', senha: 'x' });
    assert.equal(r.status, 401);
  });

  await passo('sem token → 401', async () => {
    assert.equal((await chamar('GET', '/plataforma/tenants')).status, 401);
  });

  let produtoId = '';
  let planoId = '';
  await passo('cadastra produto e plano', async () => {
    const p = await chamar('POST', '/plataforma/produtos', master, { codigo: 'erp', nome: 'Rino ERP' });
    assert.equal(p.status, 201, JSON.stringify(p.corpo));
    assert.equal(p.corpo.codigo, 'ERP');
    produtoId = p.corpo.id;
    const pl = await chamar('POST', '/plataforma/planos', master, { produtoId, nome: 'Básico', valor: 149.9, periodicidade: 'mensal', limiteUsuarios: 2 });
    assert.equal(pl.status, 201, JSON.stringify(pl.corpo));
    assert.equal(pl.corpo.valor, 149.9);
    planoId = pl.corpo.id;
  });

  await passo('validação devolve erros por campo', async () => {
    const r = await chamar('POST', '/plataforma/planos', master, { produtoId, nome: '', valor: 0, periodicidade: 'x' });
    assert.equal(r.status, 400);
    assert.ok(r.corpo.campos.nome && r.corpo.campos.valor && r.corpo.campos.periodicidade, JSON.stringify(r.corpo));
  });

  const tenant = (documento: string, nome: string, email: string) => ({
    tipoPessoa: 'juridica',
    documento,
    nome,
    email: `contato@${email}`,
    endereco: { cidade: 'Salvador', estado: 'ba' },
    admin: { nome: `Admin ${nome}`, usuario: `adm.${email.split('.')[0]}`, email: `admin@${email}` },
    contrato: { produtoId, planoId, valor: 149.9, dataInicio: '2026-01-01', dataVencimento: '2027-01-01', diaCobranca: 10 },
  });

  let tenantA = '';
  const senhas: Record<string, string> = {};
  // A senha inicial é gerada pela API e vai no e-mail de boas-vindas (6 caracteres, célula em monospace)
  const senhaDoUltimoEmail = () => emailsEmConsole.at(-1)!.html.match(/monospace[^>]*>([a-z0-9]{6})</)![1];
  await passo('cria tenants A e B (com contrato, administrador com senha gerada enviada no e-mail de boas-vindas)', async () => {
    const a = await chamar('POST', '/plataforma/tenants', master, tenant('11.222.333/0001-81', 'Empresa A', 'a.com'));
    assert.equal(a.status, 201, JSON.stringify(a.corpo));
    assert.equal(a.corpo.cliente.documento, '11222333000181');
    assert.equal(a.corpo.cliente.endereco.estado, 'BA');
    assert.equal(a.corpo.cliente.contrato.planoId, planoId);
    assert.equal(a.corpo.emailBoasVindas, 'enviado');
    const boasVindas = emailsEmConsole.at(-1)!;
    assert.equal(boasVindas.para, 'admin@a.com');
    assert.ok(boasVindas.html.includes('adm.a'), 'o login no e-mail é o usuário');
    senhas.a = senhaDoUltimoEmail();
    assert.equal(a.corpo.senhaInicial, undefined, 'com o e-mail enviado, a senha não volta na resposta');
    tenantA = a.corpo.cliente.id;
    const b = await chamar('POST', '/plataforma/tenants', master, tenant('44555666000181', 'Empresa B', 'b.com'));
    assert.equal(b.status, 201, JSON.stringify(b.corpo));
    senhas.b = senhaDoUltimoEmail();
  });

  await passo('CNPJ inválido → 400 no campo documento', async () => {
    const r = await chamar('POST', '/plataforma/tenants', master, tenant('11222333000100', 'X', 'x.com'));
    assert.equal(r.status, 400);
    assert.ok(r.corpo.campos.documento);
  });

  await passo('lista tenants com contrato e administrador', async () => {
    const r = await chamar('GET', '/plataforma/tenants', master);
    assert.equal(r.corpo.length, 2);
    assert.ok(r.corpo.every((t: { admin: { email: string } }) => t.admin.email.startsWith('admin@')));
  });

  let operador = '';
  await passo('master cria operador (senha gerada no e-mail de boas-vindas); operador entra', async () => {
    const r = await chamar('POST', '/plataforma/usuarios', master, { nome: 'Op', usuario: 'Operador.1', email: 'Op@Rino.com', tipo: 'operador' });
    assert.equal(r.status, 201, JSON.stringify(r.corpo));
    assert.equal(r.corpo.usuario.usuario, 'operador.1');
    assert.equal(r.corpo.usuario.senhaHash, undefined);
    assert.equal(r.corpo.emailBoasVindas, 'enviado');
    assert.equal(r.corpo.senhaInicial, undefined, 'com o e-mail enviado, a senha não volta na resposta');
    assert.equal(emailsEmConsole.at(-1)!.para, 'op@rino.com');
    senhas.operador = senhaDoUltimoEmail();
    operador = (await chamar('POST', '/plataforma/auth/login', undefined, { usuario: 'operador.1', senha: senhas.operador })).corpo.token;
    assert.ok(operador);
  });

  await passo('usuário (login) e e-mail não repetem (usuário do adm e administrador do cliente)', async () => {
    const base = { nome: 'Outro', tipo: 'operador' };
    const login = await chamar('POST', '/plataforma/usuarios', master, { ...base, usuario: 'OPERADOR.1', email: 'outro@rino.com' });
    assert.equal(login.status, 409, JSON.stringify(login.corpo));
    assert.ok(login.corpo.campos.usuario);
    const email = await chamar('POST', '/plataforma/usuarios', master, { ...base, usuario: 'outro', email: 'OP@rino.com' });
    assert.equal(email.status, 409, JSON.stringify(email.corpo));
    assert.ok(email.corpo.campos.email);

    const lista: { id: string; nome: string }[] = (await chamar('GET', '/plataforma/tenants', master)).corpo;
    const novo = await chamar('POST', '/plataforma/tenants', master, { ...tenant('77888999000181', 'Empresa C', 'c.com'), admin: { nome: 'Admin C', usuario: 'adm.c', email: 'ADMIN@a.com' } });
    assert.equal(novo.status, 409, JSON.stringify(novo.corpo));
    assert.ok(novo.corpo.campos['admin.email']);
    const loginRepetido = await chamar('POST', '/plataforma/tenants', master, { ...tenant('77888999000181', 'Empresa C', 'c.com'), admin: { nome: 'Admin C', usuario: 'ADM.A', email: 'admin@c.com' } });
    assert.equal(loginRepetido.status, 409, JSON.stringify(loginRepetido.corpo));
    assert.ok(loginRepetido.corpo.campos['admin.usuario']);
    assert.equal((await chamar('POST', '/plataforma/tenants', master, { ...tenant('77888999000181', 'Empresa C', 'c.com'), admin: { nome: 'Admin C', usuario: 'com espaço', email: 'admin@c.com' } })).status, 400);
    const b = lista.find((t) => t.nome === 'Empresa B')!;
    const edicao = await chamar('PUT', `/plataforma/tenants/${b.id}`, master, { ...tenant('44555666000181', 'Empresa B', 'b.com'), admin: { nome: 'Admin B', usuario: 'adm.a', email: 'admin@a.com' } });
    assert.equal(edicao.status, 409, JSON.stringify(edicao.corpo));
    assert.ok(edicao.corpo.campos['admin.email'] && edicao.corpo.campos['admin.usuario']);
    // O próprio usuário/e-mail na edição não conta como repetido
    assert.equal((await chamar('PUT', `/plataforma/tenants/${b.id}`, master, tenant('44555666000181', 'Empresa B', 'b.com'))).status, 200);
    assert.equal((await chamar('GET', '/plataforma/tenants', master)).corpo.length, 2, 'nada foi gravado');
  });

  await passo('operador: não edita tenant, não mexe em catálogo nem em usuários', async () => {
    assert.equal((await chamar('PUT', `/plataforma/tenants/${tenantA}`, operador, tenant('11222333000181', 'Mudou', 'a.com'))).status, 403);
    assert.equal((await chamar('POST', '/plataforma/produtos', operador, { nome: 'X' })).status, 403);
    assert.equal((await chamar('GET', '/plataforma/usuarios', operador)).status, 403);
  });

  await passo('operador suspende, mas não reativa', async () => {
    const s = await chamar('PATCH', `/plataforma/tenants/${tenantA}/situacao`, operador, { situacao: 'suspenso' });
    assert.equal(s.status, 200, JSON.stringify(s.corpo));
    assert.equal((await chamar('PATCH', `/plataforma/tenants/${tenantA}/situacao`, operador, { situacao: 'ativo' })).status, 403);
  });

  await passo('tenant suspenso não entra; master reativa', async () => {
    const r = await chamar('POST', '/auth/login', undefined, { usuario: 'adm.a', senha: senhas.a });
    assert.equal(r.status, 403, JSON.stringify(r.corpo));
    assert.equal((await chamar('PATCH', `/plataforma/tenants/${tenantA}/situacao`, master, { situacao: 'ativo' })).status, 200);
  });

  let tokA = '';
  let tokB = '';
  await passo('administradores entram com a senha inicial', async () => {
    const a = await chamar('POST', '/auth/login', undefined, { usuario: 'adm.a', senha: senhas.a });
    assert.equal(a.status, 200, JSON.stringify(a.corpo));
    tokA = a.corpo.token;
    assert.equal(a.corpo.empresa.nome, 'Empresa A');
    assert.ok(Number.isInteger(a.corpo.empresa.codigo) && a.corpo.empresa.codigo > 0, 'código da empresa (ID de suporte)');
    assert.ok(a.corpo.empresa.razaoSocial, 'razão social (ou nome, se vazia)');
    const b = await chamar('POST', '/auth/login', undefined, { usuario: 'adm.b', senha: senhas.b });
    assert.equal(b.status, 200, JSON.stringify(b.corpo));
    tokB = b.corpo.token;
  });

  let pessoaA = '';
  await passo('o adm não define a senha do cliente (senha enviada na edição é ignorada)', async () => {
    const corpo = { ...tenant('11222333000181', 'Empresa A', 'a.com'), admin: { nome: 'Admin Empresa A', usuario: 'adm.a', email: 'admin@a.com', senha: 'invasao123' } };
    assert.equal((await chamar('PUT', `/plataforma/tenants/${tenantA}`, master, corpo)).status, 200);
    assert.equal((await chamar('POST', '/auth/login', undefined, { usuario: 'adm.a', senha: 'invasao123' })).status, 401);
    assert.equal((await chamar('POST', '/auth/login', undefined, { usuario: 'adm.a', senha: senhas.a })).status, 200);
  });

  await passo('sequência por tenant nas pessoas (A: 2, 3 · B: 2; o 1 é o CONSUMIDOR NÃO INFORMADO)', async () => {
    const p1 = await chamar('POST', '/pessoas', tokA, { tipoPessoa: 'fisica', documento: '529.982.247-25', nome: 'Cliente A1', papeis: { cliente: true, fornecedor: false, transportadora: false } });
    assert.equal(p1.status, 201, JSON.stringify(p1.corpo));
    const p2 = await chamar('POST', '/pessoas', tokA, { tipoPessoa: 'juridica', nome: 'Fornecedor A2', papeis: { cliente: false, fornecedor: true, transportadora: false } });
    const p3 = await chamar('POST', '/pessoas', tokB, { tipoPessoa: 'juridica', nome: 'Cliente B1', papeis: { cliente: true, fornecedor: false, transportadora: false } });
    assert.deepEqual([p1.corpo.codigo, p2.corpo.codigo, p3.corpo.codigo], [2, 3, 2]);
    pessoaA = p1.corpo.id;
  });

  await passo('B não vê nem altera nem exclui as pessoas de A', async () => {
    const lista = await chamar('GET', '/pessoas?situacao=todos', tokB);
    assert.deepEqual(lista.corpo.itens.map((p: { nome: string }) => p.nome), ['Cliente B1', 'CONSUMIDOR NÃO INFORMADO']);
    assert.equal((await chamar('GET', `/pessoas/${pessoaA}`, tokB)).status, 404);
    const put = await chamar('PUT', `/pessoas/${pessoaA}`, tokB, { tipoPessoa: 'juridica', nome: 'invadido', papeis: { cliente: true, fornecedor: false, transportadora: false } });
    assert.equal(put.status, 404);
    const del = await chamar('DELETE', '/pessoas', tokB, { ids: [pessoaA] });
    assert.equal(del.corpo.excluidos, 0);
    assert.equal((await chamar('GET', `/pessoas/${pessoaA}`, tokA)).corpo.nome, 'Cliente A1');
  });

  await passo('cadastro completo de pessoa (máscaras viram dígitos, contatos, e-mails, situação em lote)', async () => {
    const r = await chamar('POST', '/pessoas', tokA, {
      tipoPessoa: 'juridica',
      documento: '11.444.777/0001-61',
      nome: 'Distribuidora Teste',
      razaoSocial: 'DISTRIBUIDORA TESTE LTDA',
      papeis: { cliente: false, fornecedor: true, transportadora: false },
      emails: ['Compras@Dist.com', 'compras@dist.com', 'fin@dist.com'],
      telefoneComercial: '(71) 3333-4444',
      telefoneCelular: '(71) 99999-8888',
      whatsapp: '(71) 99999-8888',
      dataAbertura: '2010-05-20',
      optanteSimples: true,
      indicadorIE: '1',
      inscricaoEstadual: '123456789',
      endereco: { cep: '40.010-000', logradouro: 'Rua A', numero: '10', bairro: 'Comércio', cidade: 'Salvador', estado: 'ba' },
      contatos: [
        { nome: 'Ana', email: 'ana@dist.com', telefoneCelular: '(71) 98888-7777', cargo: 'Compras' },
        { nome: '', email: '', telefoneComercial: '', telefoneCelular: '', cargo: '' },
      ],
    });
    assert.equal(r.status, 201, JSON.stringify(r.corpo));
    const p = r.corpo;
    assert.equal(p.documento, '11444777000161');
    assert.equal(typeof p.codigo, 'number', 'código gerado pelo sistema');
    assert.deepEqual(p.emails, ['compras@dist.com', 'fin@dist.com'], 'minúsculas e sem repetir');
    assert.equal(p.telefoneComercial, '7133334444');
    assert.equal(p.telefoneCelular, '71999998888');
    assert.equal(p.endereco.cep, '40010000');
    assert.equal(p.endereco.estado, 'BA');
    assert.equal(p.endereco.pais, 'Brasil');
    assert.equal(p.indicadorIE, '1');
    assert.equal(p.dataAbertura, '2010-05-20');
    assert.equal(p.contatos.length, 1, 'linha em branco não grava');
    assert.equal(p.contatos[0].telefoneCelular, '71988887777');
    const ruim = await chamar('POST', '/pessoas', tokA, {
      tipoPessoa: 'juridica', nome: 'X', papeis: { cliente: true, fornecedor: false, transportadora: false }, telefoneComercial: '(71) 333', endereco: { cep: '4001' },
    });
    assert.equal(ruim.status, 400);
    assert.ok(ruim.corpo.campos.telefoneComercial && ruim.corpo.campos['endereco.cep'], JSON.stringify(ruim.corpo.campos));
    const emailRuim = await chamar('POST', '/pessoas', tokA, { tipoPessoa: 'juridica', nome: 'X', papeis: { cliente: true, fornecedor: false, transportadora: false }, emails: ['nao-e-email'] });
    assert.ok(emailRuim.corpo.campos['emails.0']);
    assert.ok((await chamar('GET', '/pessoas?busca=fin@dist', tokA)).corpo.itens.some((x: { id: string }) => x.id === p.id), 'busca por e-mail');
    const inativa = await chamar('PATCH', '/pessoas/situacao', tokA, { ids: [p.id], ativo: false });
    assert.equal(inativa.corpo.alterados, 1);
    assert.equal((await chamar('GET', `/pessoas/${p.id}`, tokA)).corpo.ativo, false);
    assert.equal((await chamar('PATCH', '/pessoas/situacao', tokB, { ids: [p.id], ativo: true })).corpo.alterados, 0, 'outra empresa não altera');
  });

  await passo('lista de pessoas paginada no servidor (contadores das abas, ordem, filtros, por ids)', async () => {
    // A tem: Cliente A1 (ativo), Fornecedor A2 (ativo), Distribuidora Teste (inativa) e o CONSUMIDOR NÃO INFORMADO
    // pré-cadastrado (pessoa física, ativo)
    const todos = await chamar('GET', '/pessoas?situacao=todos', tokA);
    assert.deepEqual(todos.corpo.contagens, { todos: 4, ativo: 3, inativo: 1 });
    assert.equal(todos.corpo.total, 4);
    const inativos = await chamar('GET', '/pessoas?situacao=inativo', tokA);
    assert.equal(inativos.corpo.total, 1);
    assert.equal(inativos.corpo.contagens.todos, 4, 'contadores não dependem da aba');
    const desc = await chamar('GET', '/pessoas?situacao=todos&ordem=nome&direcao=desc', tokA);
    assert.deepEqual(desc.corpo.itens.map((x: { nome: string }) => x.nome), ['Fornecedor A2', 'Distribuidora Teste', 'CONSUMIDOR NÃO INFORMADO', 'Cliente A1']);
    const pagina2 = await chamar('GET', '/pessoas?situacao=todos&limite=2&pagina=2', tokA);
    assert.equal(pagina2.corpo.itens.length, 2);
    assert.equal(pagina2.corpo.total, 4);
    assert.equal((await chamar('GET', '/pessoas?situacao=todos&cidade=salv', tokA)).corpo.total, 1, 'filtro por cidade');
    assert.equal((await chamar('GET', '/pessoas?situacao=todos&documento=11.444', tokA)).corpo.total, 1, 'filtro por documento com máscara');
    assert.equal((await chamar('GET', '/pessoas?situacao=todos&tipo=fís', tokA)).corpo.total, 2, 'filtro por tipo');
    // Mais filtros em lista (vários valores separados por vírgula)
    assert.equal((await chamar('GET', '/pessoas?situacao=todos&tipo=fisica', tokA)).corpo.total, 2, 'filtro por tipo (lista)');
    assert.equal((await chamar('GET', '/pessoas?situacao=todos&tipo=fisica,estrangeira', tokA)).corpo.total, (await chamar('GET', '/pessoas?situacao=todos&tipo=fís', tokA)).corpo.total + (await chamar('GET', '/pessoas?situacao=todos&tipo=estrangeira', tokA)).corpo.total, 'vários tipos');
    const fornecedores = await chamar('GET', '/pessoas?situacao=todos&papel=fornecedor', tokA);
    assert.deepEqual(fornecedores.corpo.contagens, { todos: 2, ativo: 1, inativo: 1 });
    const ids = todos.corpo.itens.map((x: { id: string }) => x.id);
    const porIds = await chamar('GET', `/pessoas/por-ids?ids=${ids.slice(0, 2).join(',')}`, tokA);
    assert.equal(porIds.status, 200, JSON.stringify(porIds.corpo));
    assert.equal(porIds.corpo.length, 2);
    assert.equal((await chamar('GET', `/pessoas/por-ids?ids=${ids.join(',')}`, tokB)).corpo.length, 0, 'outra empresa não vê');
    assert.equal((await chamar('GET', '/pessoas/por-ids?ids=abc', tokA)).status, 400);
  });

  await passo('filtros e busca nas pessoas', async () => {
    assert.equal((await chamar('GET', '/pessoas?papel=fornecedor', tokA)).corpo.total, 1);
    assert.equal((await chamar('GET', '/pessoas?busca=52998224725', tokA)).corpo.itens[0]?.nome, 'Cliente A1');
    assert.ok((await chamar('GET', '/pessoas?busca=2', tokA)).corpo.itens.some((p: { codigo: number }) => p.codigo === 2));
  });

  await passo('escopos não se misturam', async () => {
    assert.equal((await chamar('GET', '/plataforma/tenants', tokA)).status, 403);
    assert.equal((await chamar('GET', '/pessoas', master)).status, 403);
  });

  await passo('produto com plano não é excluído (409)', async () => {
    assert.equal((await chamar('DELETE', `/plataforma/produtos/${produtoId}`, master)).status, 409);
  });

  await passo('master não se rebaixa nem se exclui', async () => {
    const eu = (await chamar('POST', '/plataforma/auth/login', undefined, { usuario: 'admin', senha: 'admin123' })).corpo.usuario;
    const r = await chamar('PUT', `/plataforma/usuarios/${eu.id}`, master, { nome: 'Administrador', usuario: 'admin', email: 'admin@rino.com', tipo: 'operador', ativo: true });
    assert.equal(r.status, 400);
    assert.equal((await chamar('DELETE', `/plataforma/usuarios/${eu.id}`, master)).status, 400);
  });

  const tokenDoUltimoEmail = () => new URL([...emailsEmConsole.at(-1)!.html.matchAll(/href="([^"]+)"/g)][0][1]).searchParams.get('token')!;

  await passo('adm: esqueci minha senha (e-mail desconhecido → 404; conhecido → link que vale uma vez)', async () => {
    assert.equal((await chamar('POST', '/plataforma/auth/esqueci-senha', undefined, { email: 'ninguem@rino.com' })).status, 404);
    const r = await chamar('POST', '/plataforma/auth/esqueci-senha', undefined, { email: 'op@rino.com' });
    assert.equal(r.status, 200, JSON.stringify(r.corpo));
    assert.equal(emailsEmConsole.at(-1)!.para, 'op@rino.com');
    const token = tokenDoUltimoEmail();
    const nova = await chamar('POST', '/plataforma/auth/redefinir-senha', undefined, { token, senha: 'novasenha9' });
    assert.equal(nova.status, 200, JSON.stringify(nova.corpo));
    assert.equal(nova.corpo.usuario.usuario, 'operador.1');
    assert.equal((await chamar('POST', '/plataforma/auth/login', undefined, { usuario: 'operador.1', senha: 'novasenha9' })).status, 200);
    assert.equal((await chamar('POST', '/plataforma/auth/login', undefined, { usuario: 'operador.1', senha: senhas.operador })).status, 401);
    assert.equal((await chamar('POST', '/plataforma/auth/redefinir-senha', undefined, { token, senha: 'outrasenha9' })).status, 400);
  });

  await passo('ERP: esqueci minha senha → link → nova senha e já entra', async () => {
    assert.equal((await chamar('POST', '/auth/esqueci-senha', undefined, { email: 'ninguem@a.com' })).status, 404);
    assert.equal((await chamar('POST', '/auth/esqueci-senha', undefined, { email: 'admin@a.com' })).status, 200);
    const token = tokenDoUltimoEmail();
    const r = await chamar('POST', '/auth/redefinir-senha', undefined, { token, senha: 'trocada123' });
    assert.equal(r.status, 200, JSON.stringify(r.corpo));
    assert.equal(r.corpo.empresa.nome, 'Empresa A');
    assert.equal((await chamar('POST', '/auth/login', undefined, { usuario: 'ADM.A', senha: 'trocada123' })).status, 200);
  });

  await passo('recursos dos planos: cadastro no adm e cards no ERP (/plano)', async () => {
    const r1 = await chamar('POST', '/plataforma/recursos', master, { produtoId, nome: 'Emissão de NF-e', ordem: 1 });
    assert.equal(r1.status, 201, JSON.stringify(r1.corpo));
    const r2 = (await chamar('POST', '/plataforma/recursos', master, { produtoId, nome: 'Controle de estoque', descricao: 'Com inventário', ordem: 2 })).corpo;
    assert.equal((await chamar('POST', '/plataforma/recursos', operador, { produtoId, nome: 'X' })).status, 403, 'operador não altera o catálogo');
    const outroProduto = (await chamar('POST', '/plataforma/produtos', master, { codigo: 'pdv', nome: 'Rino PDV' })).corpo;
    const deOutro = (await chamar('POST', '/plataforma/recursos', master, { produtoId: outroProduto.id, nome: 'Recurso do PDV' })).corpo;

    const basico = { produtoId, nome: 'Básico', valor: 149.9, periodicidade: 'mensal', limiteUsuarios: 2 };
    const b = await chamar('PUT', `/plataforma/planos/${planoId}`, master, { ...basico, recursos: [r1.corpo.id] });
    assert.equal(b.status, 200, JSON.stringify(b.corpo));
    assert.deepEqual(b.corpo.recursos, [r1.corpo.id]);
    assert.equal((await chamar('PUT', `/plataforma/planos/${planoId}`, master, { ...basico, recursos: [deOutro.id] })).status, 400, 'recurso de outro produto');
    const pro = await chamar('POST', '/plataforma/planos', master, {
      produtoId, nome: 'Profissional', valor: 599.4, periodicidade: 'semestral', limiteUsuarios: 0, destaque: true, ordem: 2, recursos: [r2.id, r1.corpo.id],
    });
    assert.equal(pro.status, 201, JSON.stringify(pro.corpo));
    assert.deepEqual(pro.corpo.recursos, [r1.corpo.id, r2.id], 'na ordem dos recursos');

    const meu = await chamar('GET', '/plano', tokA);
    assert.equal(meu.status, 200, JSON.stringify(meu.corpo));
    assert.equal(meu.corpo.produto.nome, 'Rino ERP');
    assert.equal(meu.corpo.contrato.planoId, planoId);
    assert.deepEqual(meu.corpo.recursos.map((r: { nome: string }) => r.nome), ['Emissão de NF-e', 'Controle de estoque'], 'só os recursos do produto do cliente');
    assert.deepEqual(meu.corpo.planos.map((p: { nome: string }) => p.nome), ['Básico', 'Profissional']);
    assert.equal(meu.corpo.planos[1].destaque, true);
    assert.ok(meu.corpo.usuariosAtivos >= 1);
    assert.equal((await chamar('GET', '/plano', master)).status, 403, 'token do adm não acessa a rota do ERP');

    assert.equal((await chamar('DELETE', `/plataforma/recursos/${r2.id}`, master)).status, 204);
    const planos = (await chamar('GET', '/plataforma/planos', master)).corpo;
    assert.deepEqual(planos.find((p: { id: string }) => p.id === pro.corpo.id).recursos, [r1.corpo.id], 'excluir tira o recurso dos planos');
  });

  await passo('municípios do IBGE: sincronização pelo adm, busca sem acento, código conferido nos cadastros', async () => {
    // IBGE simulado: 200 municípios por UF (+ os reais usados nos testes)
    const { createServer: criarHttp } = await import('node:http');
    const reais: Record<string, { nome: string; codigo_ibge: string }[]> = {
      BA: [
        { nome: 'Salvador', codigo_ibge: '2927408' },
        { nome: 'Teixeira de Freitas', codigo_ibge: '2931350' },
        { nome: 'São Félix', codigo_ibge: '2929206' },
      ],
    };
    const ibge = criarHttp((_req, res) => {
      const lista = Object.entries(codigosUf).flatMap(([uf, est]) => [
        ...(reais[uf] ?? []).map((m) => ({ 'municipio-id': Number(m.codigo_ibge), 'municipio-nome': m.nome, 'UF-sigla': uf })),
        ...Array.from({ length: 200 }, (_, i) => ({ 'municipio-id': est * 100000 + 50000 + i, 'municipio-nome': `Cidade ${uf} ${i + 1}`, 'UF-sigla': uf })),
      ]);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(lista));
    }).listen(0);
    const codigosUf: Record<string, number> = {
      RO: 11, AC: 12, AM: 13, RR: 14, PA: 15, AP: 16, TO: 17, MA: 21, PI: 22, CE: 23, RN: 24, PB: 25, PE: 26, AL: 27, SE: 28, BA: 29,
      MG: 31, ES: 32, RJ: 33, SP: 35, PR: 41, SC: 42, RS: 43, MS: 50, MT: 51, GO: 52, DF: 53,
    };
    await new Promise((r) => ibge.once('listening', r));
    const urlOriginal = env.MUNICIPIOS_URL;
    env.MUNICIPIOS_URL = `http://127.0.0.1:${(ibge.address() as AddressInfo).port}`;
    try {
      assert.equal((await chamar('POST', '/plataforma/tabelas-fiscais/municipios/sincronizar', operador)).status, 403, 'só master');
      const sinc = await chamar('POST', '/plataforma/tabelas-fiscais/municipios/sincronizar', master);
      assert.equal(sinc.status, 200, JSON.stringify(sinc.corpo));
      assert.equal(sinc.corpo.municipios.total, 27 * 200 + 3);

      // Empresa A foi cadastrada com cidade "Salvador"/BA sem código: a sincronização completa
      assert.equal((await chamar('GET', '/empresa', tokA)).corpo.endereco.cidadeIbge, 2927408);

      const estados = await chamar('GET', '/plataforma/municipios/estados', master);
      assert.equal(estados.corpo.length, 27, 'adm também lê');
      assert.equal(estados.corpo.find((e: { sigla: string }) => e.sigla === 'BA').codigo, 29);
      const teix = await chamar('GET', '/municipios?uf=ba&busca=teix', tokA);
      assert.deepEqual(teix.corpo[0], { codigo: 2931350, nome: 'TEIXEIRA DE FREITAS', uf: 'BA' });
      assert.equal((await chamar('GET', '/municipios?uf=BA&busca=sao fel', tokA)).corpo[0]?.codigo, 2929206, 'busca sem acento');
      assert.equal((await chamar('GET', '/municipios?busca=cidade&limite=5', tokA)).corpo.length, 5);
      assert.equal((await chamar('GET', '/municipios/2927408', tokB)).corpo.nome, 'SALVADOR', 'tabela pública');

      // Pessoa: com o código, a API grava o nome e a UF oficiais; código inexistente é recusado
      const pessoa = await chamar('POST', '/pessoas', tokA, {
        tipoPessoa: 'fisica', nome: 'Com cidade', papeis: { cliente: true, fornecedor: false, transportadora: false },
        endereco: { cidade: 'teixeira', cidadeIbge: 2931350, estado: 'sp' },
      });
      assert.equal(pessoa.status, 201, JSON.stringify(pessoa.corpo));
      assert.equal(pessoa.corpo.endereco.cidade, 'TEIXEIRA DE FREITAS');
      assert.equal(pessoa.corpo.endereco.estado, 'BA');
      assert.equal(pessoa.corpo.endereco.cidadeIbge, 2931350);
      // Mais filtros: cidade pelo código IBGE (vários separados por vírgula) e estado em lista
      const porCidade = (await chamar('GET', '/pessoas?situacao=todos&cidade=2931350,2927408', tokA)).corpo as { itens: { id: string }[] };
      assert.ok(porCidade.itens.some((p) => p.id === pessoa.corpo.id), 'filtro por cidade (IBGE)');
      const porUf = (await chamar('GET', '/pessoas?situacao=todos&uf=SP,BA', tokA)).corpo as { itens: { id: string }[] };
      assert.ok(porUf.itens.some((p) => p.id === pessoa.corpo.id), 'filtro por estado (lista)');
      const errada = await chamar('POST', '/pessoas', tokA, { tipoPessoa: 'fisica', nome: 'X', papeis: { cliente: true, fornecedor: false, transportadora: false }, endereco: { cidadeIbge: 2999999 } });
      assert.equal(errada.status, 400);
      assert.ok(errada.corpo.campos['endereco.cidadeIbge']);
    } finally {
      ibge.close();
      env.MUNICIPIOS_URL = urlOriginal;
    }
  });

  await passo('ERP: dados da empresa (administrador altera; CNPJ não muda; CNAE da tabela oficial)', async () => {
    const cnaes = (await chamar('GET', '/cnaes', tokA)).corpo as { codigo: string; descricao: string }[];
    assert.equal(cnaes.length, 1332);
    assert.ok(cnaes.some((c) => c.codigo === '7312-2/00'));
    const antes = (await chamar('GET', '/empresa', tokA)).corpo;
    assert.equal(antes.documento, '11222333000181');
    const corpo = {
      razaoSocial: 'Empresa A Ltda',
      nomeFantasia: 'Empresa A',
      cnae: '4721-1/02',
      dataFundacao: '2020-03-15',
      regime: 'simples',
      optanteMei: false,
      vendeProduto: true,
      vendeServico: false,
      endereco: { cep: '45.985-580', logradouro: 'Rua José Tomás da Silva', numero: '417', complemento: '', bairro: 'Centro', cidade: 'Teixeira de Freitas', cidadeIbge: 2931350, uf: 'ba' },
      telefone: '(73) 9990-3767',
      email: 'contato@a.com',
      documento: '99999999999999',
    };
    const r = await chamar('PUT', '/empresa', tokA, corpo);
    assert.equal(r.status, 200, JSON.stringify(r.corpo));
    assert.equal(r.corpo.cnae.descricao, 'Padaria e confeitaria com predominância de revenda');
    assert.equal(r.corpo.endereco.cep, '45985580');
    assert.equal(r.corpo.endereco.uf, 'BA');
    assert.equal(r.corpo.endereco.cidade, 'TEIXEIRA DE FREITAS', 'nome oficial do IBGE');
    assert.equal(r.corpo.endereco.cidadeIbge, 2931350);
    const semCidade = await chamar('PUT', '/empresa', tokA, { ...corpo, endereco: { ...corpo.endereco, cidadeIbge: undefined } });
    assert.equal(semCidade.status, 400);
    assert.ok(semCidade.corpo.campos['endereco.cidadeIbge'], JSON.stringify(semCidade.corpo));
    assert.equal(r.corpo.documento, '11222333000181', 'o CNPJ não muda pelo ERP');
    assert.equal((await chamar('PUT', '/empresa', tokA, { ...corpo, cnae: '9999-9/99' })).status, 400);
    const semVenda = await chamar('PUT', '/empresa', tokA, { ...corpo, vendeProduto: false });
    assert.equal(semVenda.status, 400);
    assert.ok(semVenda.corpo.campos.vende);
    assert.equal((await chamar('GET', '/empresa', master)).status, 403, 'token do adm não acessa');
    // A alteração entra no log da própria empresa (escopo erp), com o usuário do ERP
    const { comPlataforma } = await import('../db/contexto.js');
    const log = await comPlataforma(undefined, (trx) =>
      trx.selectFrom('logs').select(['escopo', 'usuarioLogin', 'tenantId', 'depois']).where('entidade', '=', 'tenants').where('acao', '=', 'alteracao').orderBy('id', 'desc').executeTakeFirstOrThrow(),
    );
    assert.equal(log.escopo, 'erp');
    assert.equal(log.usuarioLogin, 'adm.a');
    assert.equal(log.tenantId, tenantA);
    assert.equal((log.depois as Record<string, unknown>).cnae, '4721-1/02');
    // Termos e garantia da OS: fica só negrito e listas (sem script, atributos, links ou títulos)
    const termos = await chamar('PUT', '/empresa', tokA, {
      ...corpo,
      vendeServico: true,
      osTermos: '<p style="text-align: center">Garantia de <b>90 dias</b><script>alert(1)</script></p><ul><li onclick="x()">Peças</li></ul><h2><a href="https://x.com">Ver</a></h2>',
    });
    assert.equal(termos.status, 200, JSON.stringify(termos.corpo));
    assert.equal(termos.corpo.osTermos, '<p>Garantia de <strong>90 dias</strong></p><ul><li>Peças</li></ul>Ver');
    assert.equal((await chamar('PUT', '/empresa', tokA, corpo)).corpo.osTermos, termos.corpo.osTermos, 'sem o campo, mantém o gravado');
    assert.equal((await chamar('PUT', '/empresa', tokA, { ...corpo, osTermos: '<p><br></p>' })).corpo.osTermos, '', 'texto vazio vira vazio');

    // Marca: PNG gerado aqui (quadrado e não quadrado)
    const zlib = await import('node:zlib');
    const png = (l: number, a: number) => {
      const bloco = (tipo: string, dados: Buffer) => {
        const t = Buffer.concat([Buffer.from(tipo, 'ascii'), dados]);
        const tam = Buffer.alloc(4);
        tam.writeUInt32BE(dados.length);
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(zlib.crc32(t) >>> 0);
        return Buffer.concat([tam, t, crc]);
      };
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(l, 0);
      ihdr.writeUInt32BE(a, 4);
      ihdr[8] = 8; // 8 bits
      ihdr[9] = 6; // RGBA
      const linhas = Buffer.alloc((l * 4 + 1) * a);
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const b = Buffer.concat([sig, bloco('IHDR', ihdr), bloco('IDAT', zlib.deflateSync(linhas)), bloco('IEND', Buffer.alloc(0))]);
      return `data:image/png;base64,${b.toString('base64')}`;
    };
    assert.equal((await chamar('GET', '/empresa/marca', tokA)).corpo.imagem, null);
    assert.equal((await chamar('PUT', '/empresa/marca', tokA, { imagem: png(300, 200) })).status, 400, 'precisa ser quadrada');
    assert.equal((await chamar('PUT', '/empresa/marca', tokA, { imagem: 'data:image/png;base64,' + Buffer.from('nao e png').toString('base64') })).status, 400);
    assert.equal((await chamar('PUT', '/empresa/marca', tokA, { imagem: png(256, 256) })).status, 204);
    const marca = (await chamar('GET', '/empresa/marca', tokA)).corpo;
    assert.match(marca.imagem, /^data:image\/png;base64,iVBOR/);
    // Outra empresa não vê a marca de A
    const tokB2 = (await chamar('POST', '/auth/login', undefined, { usuario: 'adm.b', senha: senhas.b })).corpo.token;
    assert.equal((await chamar('GET', '/empresa/marca', tokB2)).corpo.imagem, null);
    const logMarca = await comPlataforma(undefined, (trx) =>
      trx.selectFrom('logs').select(['escopo', 'usuarioLogin', 'depois']).where('entidade', '=', 'empresas_marca').orderBy('id', 'desc').executeTakeFirstOrThrow(),
    );
    assert.equal(logMarca.usuarioLogin, 'adm.a');
    assert.ok(!JSON.stringify(logMarca.depois).includes('iVBOR'), 'o log não guarda a imagem');
    // Logo da etiqueta: no formato da imagem (retangular), separada da logo do sistema
    assert.equal((await chamar('PUT', '/empresa/marca-etiqueta', tokA, { imagem: png(300, 120) })).status, 204, 'retangular é aceita');
    assert.match((await chamar('GET', '/empresa/marca-etiqueta', tokA)).corpo.imagem, /^data:image\/png;base64,iVBOR/);
    assert.equal((await chamar('GET', '/empresa/marca-etiqueta', tokB2)).corpo.imagem, null, 'outra empresa não vê');
    assert.equal((await chamar('PUT', '/empresa/marca-etiqueta', tokA, { imagem: png(1200, 300) })).status, 400, 'acima de 1000 px');
    // Excluir a logo do sistema não apaga a da etiqueta (e vice-versa)
    assert.equal((await chamar('DELETE', '/empresa/marca', tokA)).status, 204);
    assert.equal((await chamar('GET', '/empresa/marca', tokA)).corpo.imagem, null);
    assert.notEqual((await chamar('GET', '/empresa/marca-etiqueta', tokA)).corpo.imagem, null, 'a logo da etiqueta continua');
    assert.equal((await chamar('DELETE', '/empresa/marca-etiqueta', tokA)).status, 204);
    assert.equal((await chamar('GET', '/empresa/marca-etiqueta', tokA)).corpo.imagem, null);

    // Avatar do usuário: menor (64 a 256 px), só o próprio
    assert.equal((await chamar('PUT', '/minha-conta/avatar', tokA, { imagem: png(512, 512) })).status, 400, 'avatar acima de 256 px');
    assert.equal((await chamar('PUT', '/minha-conta/avatar', tokA, { imagem: png(128, 128) })).status, 204);
    assert.match((await chamar('GET', '/minha-conta/avatar', tokA)).corpo.imagem, /^data:image\/png;base64,/);
    assert.equal((await chamar('GET', '/minha-conta/avatar', tokB2)).corpo.imagem, null, 'cada usuário vê o próprio');
    assert.equal((await chamar('DELETE', '/minha-conta/avatar', tokA)).status, 204);
    assert.equal((await chamar('GET', '/minha-conta/avatar', tokA)).corpo.imagem, null);

    // Certificado digital A1: PFX gerado aqui (e-CNPJ: CN "RAZÃO:CNPJ")
    const forge = (await import('node-forge')).default;
    const gerarPfx = (cn: string, senha: string, dias = 365) => {
      const chaves = forge.pki.rsa.generateKeyPair(1024);
      const cert = forge.pki.createCertificate();
      cert.publicKey = chaves.publicKey;
      cert.serialNumber = '01';
      cert.validity.notBefore = new Date(Date.now() - 86_400_000 * 2);
      cert.validity.notAfter = new Date(Date.now() + 86_400_000 * dias);
      cert.setSubject([{ name: 'commonName', value: cn }]);
      cert.setIssuer([{ name: 'commonName', value: cn }]);
      cert.sign(chaves.privateKey);
      const p12 = forge.pkcs12.toPkcs12Asn1(chaves.privateKey, [cert], senha, { algorithm: '3des' });
      return Buffer.from(forge.asn1.toDer(p12).getBytes(), 'binary').toString('base64');
    };
    assert.equal((await chamar('GET', '/certificado', tokA)).corpo.configurado, false);
    const certA = gerarPfx('EMPRESA A LTDA:11222333000181', 'segredo1');
    const senhaErrada = await chamar('PUT', '/certificado', tokA, { nome: 'a.pfx', arquivo: certA, senha: 'x' });
    assert.equal(senhaErrada.status, 400);
    assert.ok(senhaErrada.corpo.campos.senha);
    const outraEmpresa = await chamar('PUT', '/certificado', tokA, { nome: 'b.pfx', arquivo: gerarPfx('OUTRA SA:44555666000181', 'x1'), senha: 'x1' });
    assert.equal(outraEmpresa.status, 400, 'certificado de outro CNPJ');
    assert.equal((await chamar('PUT', '/certificado', tokA, { nome: 'v.pfx', arquivo: gerarPfx('EMPRESA A LTDA:11222333000181', 'x1', -5), senha: 'x1' })).status, 400, 'vencido');
    assert.equal((await chamar('PUT', '/certificado', tokA, { nome: 'a.txt', arquivo: certA, senha: 'segredo1' })).status, 400, 'extensão');
    const ok = await chamar('PUT', '/certificado', tokA, { nome: 'empresa-a.pfx', arquivo: certA, senha: 'segredo1' });
    assert.equal(ok.status, 200, JSON.stringify(ok.corpo));
    assert.equal(ok.corpo.titular, 'EMPRESA A LTDA');
    assert.equal(ok.corpo.cnpj, '11222333000181');
    assert.equal(ok.corpo.situacao, 'valido');
    assert.ok(!JSON.stringify(ok.corpo).includes('segredo1') && !('arquivo' in ok.corpo && ok.corpo.arquivo !== 'empresa-a.pfx'), 'nem arquivo nem senha voltam');
    assert.equal((await chamar('GET', '/certificado', tokB2)).corpo.configurado, false, 'outra empresa não vê');
    const gravado = await comPlataforma(undefined, (trx) => trx.selectFrom('certificadosDigitais').select(['pfxCifrado', 'senhaCifrada']).executeTakeFirstOrThrow());
    assert.ok(gravado.senhaCifrada.startsWith('v1:') && !gravado.senhaCifrada.includes('segredo1'), 'senha cifrada no banco');
    const logCert = await comPlataforma(undefined, (trx) =>
      trx.selectFrom('logs').select(['depois']).where('entidade', '=', 'certificados_digitais').orderBy('id', 'desc').executeTakeFirstOrThrow(),
    );
    assert.ok(!JSON.stringify(logCert.depois).includes('segredo1') && !JSON.stringify(logCert.depois).includes('v1:'), 'log sem segredo');

    // Tabelas fiscais (compartilhadas): IBPT por UF e cClassTrib (usa o certificado de um cliente ativo)
    const { createServer: criarHttp } = await import('node:http');
    let chamadasIbpt = 0;
    // SPED falso: arquivos em Windows-1252 com CRLF, como o oficial
    const latin1 = (texto: string) => Buffer.from(texto.replace(/\n/g, '\r\n'), 'latin1');
    const { createHash } = await import('node:crypto');
    const arquivo = (versao: string, texto: () => string) => ({ versao, conteudo: () => latin1(texto()), hash: () => createHash('sha1').update(latin1(texto())).digest('hex').toUpperCase() });
    let cestSpedTexto =
      'versão=18 COD_CEST, DESC_CEST, DT_INI, DT_FIM\n0100100|Verificar no Convênio|01012018|\n0104200|x|01012018|\n0111000|Corrente|01012018|31122019\n0302100|x|01012018|\n1702405|x|01012018|\n';
    // Convênio ICMS 142/18 falso, no layout da página do CONFAZ: redação vigente normal e a anterior em verde
    const linhaCest = (item: string, cest: string, ncm: string, desc: string, verde = false) =>
      `<tr><td><p class="A${verde ? '9-2Tabelajustificadoverde' : '7-2Tabelajustificado'}">${item}</p></td><td><p>${cest}</p></td><td><p>${ncm}</p></td><td width="456"><p>${desc}</p></td></tr>`;
    const paginaCest = [
      '<html><body><p class="A6-1Subtitulo">AUTOPE&Ccedil;AS</p><table><tbody><tr><td>ITEM</td><td>CEST</td><td>NCM/SH</td><td>DESCRIÇÃO</td></tr>',
      linhaCest('1.0', '01.001.00', '3815.12.10 3815.12.90', 'Catalisadores em colmeia'),
      '<tr><td colspan="4"><p class="A8-1Remissao">Nova redação dada ao item 42.0</p></td></tr>',
      linhaCest('42.0', '01.042.00', '8421.32.00', 'Depuradores por conversão catalítica'),
      linhaCest('42.0', '01.042.00', '8421.39.20', 'Depuradores (redação original)', true),
      linhaCest('110.0', '01.110.00', '7314.50.00', 'REVOGADO'),
      linhaCest('110.0', '01.110.00', '7314.50.00', 'Corrente de transmissão', true),
      '</tbody></table><p class="A6-1Subtitulo">CERVEJAS, CHOPES, REFRIGERANTES, ÁGUAS E OUTRAS BEBIDAS</p><table><tbody>',
      linhaCest('21.0', '03.021.00', '2203.00.00', 'Cerveja'),
      '</tbody></table><p class="A6-1Subtitulo">PRODUTOS ALIMENTÍCIOS</p><table><tbody>',
      linhaCest('23.1', '17.024.05', '0406.10.90', 'Queijo cremoso (&ldquo;cream cheese&rdquo;) &amp; similares'),
      linhaCest('23.1', '17.024.05', '0406.90', 'Queijo cremoso (“cream cheese”)'),
      linhaCest('99.0', '28.999.00', '-', 'Outros produtos comercializados pelo sistema porta a porta'),
      '</tbody></table></body></html>',
    ].join('\n');
    let cfopTexto = 'versão=10 CFOP, DESC_CFOP, DT_INI, DT_FIM\n1102|Compra para comercialização|01012009|\n5102|Venda de mercadoria adquirida ou recebida de terceiros|01012009|\n5999|Outra saída antiga|01012009|31122010\n';
    const spedArquivos: Record<string, { sistema: string; tipo: string; versao: string; conteudo: () => Buffer; hash: () => string }> = {
      144: { sistema: 'SpedPisCofins', tipo: 'SPEDPISCOFINS_CFOP', ...arquivo('10', () => cfopTexto) },
      145: { sistema: 'SpedPisCofins', tipo: 'SPEDPISCOFINS_CST_PIS', ...arquivo('1.0', () => 'versão=1.0 cod|desc\n01|Operação Tributável com Alíquota Básica|01012006|\n50|Operação com Direito a Crédito|01012006|\n99|Outras Operações|01012006|\n') },
      146: { sistema: 'SpedPisCofins', tipo: 'SPEDPISCOFINS_CST_COFINS', ...arquivo('1.0', () => 'versão=1.0\n01|Operação Tributável com Alíquota Básica|01012006|\n') },
      130: { sistema: 'SpedFiscal', tipo: 'SIT_TRIB_ICMS', ...arquivo('4', () => 'versão=4\n000|Nacional - Tributada integralmente|01012013|\n000|Nacional - Tributada integralmente (antiga)|01012009|31122012\n') },
      26: { sistema: 'SpedFiscal', tipo: 'SIT_TRIB_IPI', ...arquivo('1.0', () => 'versão=1.0\n00|Entrada com recuperação de crédito|01012009|\n50|Saída tributada|01012009|\n') },
      996: { sistema: 'SpedFiscal', tipo: 'COD_CEST', ...arquivo('18', () => cestSpedTexto) },
    };
    const spedDownloads: string[] = [];
    const fonte = criarHttp((req, res) => {
      const url = new URL(req.url!, 'http://x');
      if (url.pathname === '/ibpt') {
        chamadasIbpt++;
        const uf = url.searchParams.get('uf');
        if (uf === 'AC') return void res.writeHead(500).end('falha');
        const item = (codigo: string, ex: string | null, tipo: string, descricao: string) => ({
          codigo, ex, tipo, descricao, nacionalfederal: '13.45', importadosfederal: '15.45', estadual: '18.00', municipal: '0.00',
          vigenciainicio: '01/10/2026', vigenciafim: '31/12/2026', versao: '26.2.B', fonte: 'IBPT/empresometro.com.br', uf,
        });
        const ncm = chamadasIbpt === 1
          ? [item('01012100', null, '0', 'Cavalos reprodutores'), item('01012100', '01', '0', 'Cavalos - ex 01'), item('0101', null, '1', 'Serviço'), item('01012100', null, '0', 'Repetido')]
          : [item('02011000', null, '0', 'Carne bovina')];
        return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ versao: '26.2.B', uf, total: ncm.length, ncm }));
      }
      if (url.pathname === '/sped/WsConsulta/WsConsulta.asmx/consultarVersoesTabelasExternas') {
        const sistema = url.searchParams.get('codigoSistema')!;
        const tabelas = Object.entries(spedArquivos)
          .filter(([, a]) => a.sistema === sistema)
          .map(([id, a]) => `<tabela id="${id}" tipo="${a.tipo}" desc="x" versao="${a.versao}" dtCriacao="2008-12-23" dtVersao="2026-10-01" hash="${a.hash()}" />`)
          .join('');
        const meta = `<?xml version="1.0"?><sistema cod="${sistema}"><tabelas><tabelas_externas>${tabelas}</tabelas_externas></tabelas></sistema>`;
        const corpo = `<?xml version="1.0" encoding="utf-8"?><RetornoVersoesTabelasExternas><codigoRetorno>101</codigoRetorno><metadadosXml>${meta.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</metadadosXml></RetornoVersoesTabelasExternas>`;
        return void res.writeHead(200, { 'content-type': 'text/xml' }).end(corpo);
      }
      if (url.pathname === '/sped/wsconsulta/obterTabela.ashx') {
        spedDownloads.push(url.searchParams.get('idTabela')!);
        const a = spedArquivos[url.searchParams.get('idTabela')!];
        return void res.writeHead(a ? 200 : 404).end(a ? a.conteudo() : '');
      }
      if (url.pathname === '/cest') return void res.writeHead(200, { 'content-type': 'text/html;charset=utf-8' }).end(paginaCest);
      if (url.pathname === '/classtrib') {
        const csts = [
          { CST: '000', DescricaoCST: 'Tributação integral', IndIBSCBS: 1, classificacoesTributarias: [
            { cClassTrib: '000001', DescricaoClassTrib: 'Situações tributadas integralmente', pRedIBS: 0, pRedCBS: 0, TipoAliquota: 'Padrão', IndNFe: 1, IndNFCe: 1, InicioVigencia: '2026-01-01T00:00:00', FimVigencia: null, Link: 'https://x' },
          ] },
          { CST: '200', DescricaoCST: 'Alíquota reduzida', classificacoesTributarias: [
            { cClassTrib: '200003', DescricaoClassTrib: 'Redução de 60%', pRedIBS: 60, pRedCBS: 60, TipoAliquota: 'Uniforme setorial', IndNFe: 1, IndNFCe: 0, InicioVigencia: '2026-01-01' },
          ] },
        ];
        return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(csts));
      }
      res.writeHead(404).end();
    }).listen(0);
    await new Promise((r) => fonte.once('listening', r));
    const urlsOriginais = { IBPT_URL: env.IBPT_URL, CCLASSTRIB_URL: env.CCLASSTRIB_URL, SPED_URL: env.SPED_URL, CEST_URL: env.CEST_URL };
    env.IBPT_URL = `http://127.0.0.1:${(fonte.address() as AddressInfo).port}/ibpt`;
    env.CCLASSTRIB_URL = `http://127.0.0.1:${(fonte.address() as AddressInfo).port}/classtrib`;
    env.SPED_URL = `http://127.0.0.1:${(fonte.address() as AddressInfo).port}/sped`;
    env.CEST_URL = `http://127.0.0.1:${(fonte.address() as AddressInfo).port}/cest`;
    try {
      const sit = await chamar('GET', '/plataforma/tabelas-fiscais', master);
      assert.equal(sit.status, 200, JSON.stringify(sit.corpo));
      assert.equal(sit.corpo.ibpt.length, 27);
      assert.equal(sit.corpo.ibpt.find((u: { uf: string }) => u.uf === 'BA').sincronizadoEm, null);
      assert.equal((await chamar('POST', '/plataforma/tabelas-fiscais/ibpt/BA/sincronizar', operador)).status, 403, 'só master');
      assert.equal((await chamar('POST', '/plataforma/tabelas-fiscais/ibpt/XX/sincronizar', master)).status, 400);

      const ba = await chamar('POST', '/plataforma/tabelas-fiscais/ibpt/ba/sincronizar', master);
      assert.equal(ba.status, 200, JSON.stringify(ba.corpo));
      const linhaBa = ba.corpo.ibpt.find((u: { uf: string }) => u.uf === 'BA');
      assert.equal(linhaBa.total, 3, 'chave (código, ex, tipo) sem duplicar');
      assert.equal(linhaBa.versao, '26.2.B');
      assert.equal(linhaBa.vigenciaFim, '2026-12-31');
      assert.ok(linhaBa.sincronizadoEm && linhaBa.sincronizadoPor);
      await chamar('POST', '/plataforma/tabelas-fiscais/ibpt/SP/sincronizar', master);

      // Nova sincronização: a tabela anterior do estado é apagada (fica só a nova); os outros estados não mudam
      const ba2 = await chamar('POST', '/plataforma/tabelas-fiscais/ibpt/BA/sincronizar', master);
      assert.equal(ba2.corpo.ibpt.find((u: { uf: string }) => u.uf === 'BA').total, 1);
      // Sempre a UF do cadastro da empresa (BA); UF na URL é ignorada
      const erpBa = await chamar('GET', '/tabelas-fiscais/ibpt?uf=SP', tokA);
      assert.equal(erpBa.corpo.uf, 'BA');
      assert.equal(erpBa.status, 200, JSON.stringify(erpBa.corpo));
      assert.deepEqual(erpBa.corpo.itens.map((i: { codigo: string }) => i.codigo), ['02011000']);
      assert.equal(erpBa.corpo.itens[0].nacionalFederal, 13.45);

      // Falha da fonte: 502, erro registrado e a tabela anterior fica intacta
      const falha = await chamar('POST', '/plataforma/tabelas-fiscais/ibpt/AC/sincronizar', master);
      assert.equal(falha.status, 502);
      const sitAc = (await chamar('GET', '/plataforma/tabelas-fiscais', master)).corpo.ibpt.find((u: { uf: string }) => u.uf === 'AC');
      assert.match(sitAc.erro, /500/);

      // cClassTrib: sem certificado de cliente → 400; com certificado válido de cliente ativo → sincroniza
      assert.equal((await chamar('DELETE', '/certificado', tokA)).status, 204);
      const semCert = await chamar('POST', '/plataforma/tabelas-fiscais/cclasstrib/sincronizar', master);
      assert.equal(semCert.status, 400, JSON.stringify(semCert.corpo));
      assert.match(semCert.corpo.erro, /certificado/);
      assert.equal((await chamar('PUT', '/certificado', tokA, { nome: 'empresa-a.pfx', arquivo: certA, senha: 'segredo1' })).status, 200);
      const cc = await chamar('POST', '/plataforma/tabelas-fiscais/cclasstrib/sincronizar', master);
      assert.equal(cc.status, 200, JSON.stringify(cc.corpo));
      assert.equal(cc.corpo.cclasstrib.total, 2);
      assert.equal(cc.corpo.cclasstrib.erro, '', 'sucesso limpa o erro anterior');
      const erpCc = await chamar('GET', '/tabelas-fiscais/cclasstrib', tokB2);
      assert.equal(erpCc.status, 200);
      const reduzida = erpCc.corpo.itens.find((i: { codigo: string }) => i.codigo === '200003');
      assert.equal(reduzida.cst, '200');
      assert.equal(reduzida.pRedIbs, 60);
      assert.equal(reduzida.indNfce, false);
      assert.equal(erpCc.corpo.itens.find((i: { codigo: string }) => i.codigo === '000001').inicioVigencia, '2026-01-01');
      assert.equal((await chamar('POST', '/plataforma/tabelas-fiscais/cclasstrib/sincronizar', master)).corpo.cclasstrib.total, 2, 'nova sincronização substitui, sem duplicar');

      // SPED: CFOP e CSTs (todas de uma vez baixam só o que mudou; uma só sempre baixa) e CSOSN fixo da migração
      const csosn = await chamar('GET', '/tabelas-fiscais/codigos/csosn', tokA);
      assert.equal(csosn.corpo.length, 10);
      assert.equal((await chamar('POST', '/plataforma/tabelas-fiscais/sped/sincronizar', operador)).status, 403, 'só master');
      const todas = await chamar('POST', '/plataforma/tabelas-fiscais/sped/sincronizar', master);
      assert.equal(todas.status, 200, JSON.stringify(todas.corpo));
      assert.deepEqual(todas.corpo.atualizadas, ['CFOP', 'CST ICMS', 'CST IPI', 'CST PIS', 'CST COFINS']);
      assert.deepEqual(todas.corpo.falhas, []);
      const cfopSinc = todas.corpo.situacao.sped.find((x: { tabela: string }) => x.tabela === 'cfop');
      assert.equal(cfopSinc.total, 3);
      assert.equal(cfopSinc.versao, '10');
      assert.equal(cfopSinc.versaoData, '2026-10-01');
      assert.equal(todas.corpo.situacao.csosn.total, 10);

      const cfopSaida = await chamar('GET', '/tabelas-fiscais/codigos/cfop?uso=saida', tokB2);
      assert.deepEqual(cfopSaida.corpo.map((c: { codigo: string }) => c.codigo), ['5102'], 'só saídas vigentes');
      assert.equal(cfopSaida.corpo[0].descricao, 'Venda de mercadoria adquirida ou recebida de terceiros', 'acentos do Windows-1252');
      assert.equal((await chamar('GET', '/tabelas-fiscais/codigos/cfop?todos=true', tokA)).corpo.length, 3);
      const pisSaida = await chamar('GET', '/tabelas-fiscais/codigos/cst_pis?uso=saida', tokA);
      assert.deepEqual(pisSaida.corpo.map((c: { codigo: string }) => c.codigo), ['01', '99'], 'PIS: 01-49 saída e 99 nos dois sentidos');
      assert.deepEqual((await chamar('GET', '/tabelas-fiscais/codigos/cst_ipi?uso=saida', tokA)).corpo.map((c: { codigo: string }) => c.codigo), ['50']);
      const icms = await chamar('GET', '/tabelas-fiscais/codigos/cst_icms', tokA);
      assert.equal(icms.corpo.length, 1, 'um código por linha: a vigência atual');
      assert.equal(icms.corpo[0].descricao, 'Nacional - Tributada integralmente');
      assert.equal((await chamar('GET', '/tabelas-fiscais/codigos/ncm', tokA)).status, 400);

      // Sem mudança de versão nada é baixado; CFOP com versão nova substitui a tabela inteira
      spedDownloads.length = 0;
      const semMudanca = await chamar('POST', '/plataforma/tabelas-fiscais/sped/sincronizar', master);
      assert.deepEqual(semMudanca.corpo.atualizadas, []);
      assert.deepEqual(spedDownloads, []);
      cfopTexto = 'versão=11\n5102|Venda de mercadoria adquirida ou recebida de terceiros|01012009|\n';
      const mudou = await chamar('POST', '/plataforma/tabelas-fiscais/sped/sincronizar', master);
      assert.deepEqual(mudou.corpo.atualizadas, ['CFOP']);
      assert.deepEqual(spedDownloads, ['144']);
      assert.equal((await chamar('GET', '/tabelas-fiscais/codigos/cfop?todos=true', tokA)).corpo.length, 1, 'tabela anterior apagada');
      // Forçar uma tabela baixa mesmo sem mudança
      const forcada = await chamar('POST', '/plataforma/tabelas-fiscais/sped/cst_ipi/sincronizar', master);
      assert.deepEqual(forcada.corpo.atualizadas, ['CST IPI']);
      assert.equal((await chamar('POST', '/plataforma/tabelas-fiscais/sped/csosn/sincronizar', master)).status, 400, 'CSOSN não vem do SPED');
      // Hash diferente do publicado: recusa e mantém a tabela
      const original = spedArquivos[26].hash;
      spedArquivos[26].hash = () => 'A'.repeat(40);
      const hashErrado = await chamar('POST', '/plataforma/tabelas-fiscais/sped/cst_ipi/sincronizar', master);
      assert.equal(hashErrado.status, 502);
      assert.match(hashErrado.corpo.erro, /hash/);
      spedArquivos[26].hash = original;
      assert.equal((await chamar('GET', '/tabelas-fiscais/codigos/cst_ipi', tokA)).corpo.length, 2);

      // CEST: Convênio ICMS 142/18 (só a redação vigente; revogado sai; NCM de várias linhas somados), conferido com o SPED
      assert.equal((await chamar('POST', '/plataforma/tabelas-fiscais/cest/sincronizar', operador)).status, 403, 'só master');
      const cest = await chamar('POST', '/plataforma/tabelas-fiscais/cest/sincronizar', master);
      assert.equal(cest.status, 200, JSON.stringify(cest.corpo));
      assert.equal(cest.corpo.cest.total, 5);
      assert.equal(cest.corpo.cest.versao, 'SPED v18');
      const erpCest = await chamar('GET', '/tabelas-fiscais/cest', tokB2);
      assert.equal(erpCest.status, 200, JSON.stringify(erpCest.corpo));
      assert.deepEqual(erpCest.corpo.map((c: { codigo: string }) => c.codigo), ['01.001.00', '01.042.00', '03.021.00', '17.024.05', '28.999.00']);
      const porCodigo = (c: string) => erpCest.corpo.find((x: { codigo: string }) => x.codigo === c);
      assert.deepEqual(porCodigo('01.001.00').ncms, ['38151210', '38151290']);
      assert.equal(porCodigo('01.001.00').segmento, 'AUTOPEÇAS', 'entidade HTML do subtítulo');
      assert.deepEqual(porCodigo('01.042.00').ncms, ['84213200'], 'só a redação vigente (a anterior em verde fica de fora)');
      assert.equal(porCodigo('01.042.00').descricao, 'Depuradores por conversão catalítica');
      assert.deepEqual(porCodigo('17.024.05').ncms, ['04061090', '040690'], 'NCM das duas linhas do mesmo CEST');
      assert.equal(porCodigo('17.024.05').descricao, 'Queijo cremoso (“cream cheese”) & similares');
      assert.deepEqual(porCodigo('28.999.00').ncms, []);
      assert.equal(porCodigo('03.021.00').segmento, 'CERVEJAS, CHOPES, REFRIGERANTES, ÁGUAS E OUTRAS BEBIDAS');
      // Leitura que deixa de fora muitos CEST vigentes no SPED: layout mudou → 502 e a tabela anterior fica
      const textoOriginal = cestSpedTexto;
      cestSpedTexto += '0200100|x|01012018|\n0200200|x|01012018|\n';
      const layout = await chamar('POST', '/plataforma/tabelas-fiscais/cest/sincronizar', master);
      assert.equal(layout.status, 502);
      assert.match(layout.corpo.erro, /deixou de fora 2 CEST/);
      assert.equal((await chamar('GET', '/tabelas-fiscais/cest', tokA)).corpo.length, 5);
      assert.match((await chamar('GET', '/plataforma/tabelas-fiscais', master)).corpo.cest.erro, /layout/);
      cestSpedTexto = textoOriginal;

      // Grupos tributários: códigos conferidos nas tabelas do SPED; CSOSN exigido no Simples (empresa A), CST no regime normal
      cfopTexto = 'versão=12\n5102|Venda de mercadoria adquirida ou recebida de terceiros|01012009|\n6102|Venda de mercadoria adquirida ou recebida de terceiros (fora do estado)|01012009|\n1102|Compra para comercialização|01012009|\n';
      assert.equal((await chamar('POST', '/plataforma/tabelas-fiscais/sped/cfop/sincronizar', master)).status, 200);
      const grupo = { nome: 'Revenda varejo', cfopInterno: '5102', cfopExterno: '6102', csosn: '102', cstPis: '01', aliquotaPis: 0.65, cstCofins: '01', aliquotaCofins: 3, cstIpi: '50', mva: 140 };
      const listaVazia = await chamar('GET', '/grupos-tributarios', tokA);
      assert.equal(listaVazia.status, 200, JSON.stringify(listaVazia.corpo));
      assert.equal(listaVazia.corpo.usaCsosn, true, 'empresa A no Simples');
      // Empresa nova já vem com os dois grupos de referência (CSOSN e CST preenchidos; PIS/COFINS 49; IPI 53)
      const padrao = listaVazia.corpo.grupos.map((g: Record<string, string>) => [g.nome, g.cfopInterno, g.cfopExterno, g.csosn, g.cstIcms, g.cstPis, g.cstCofins, g.cstIpi]);
      assert.deepEqual(padrao, [
        ['Revenda com substituição tributária', '5405', '6404', '500', '60', '49', '49', '53'],
        ['Revenda tributada', '5102', '6102', '102', '00', '49', '49', '53'],
      ]);
      const semCsosn = await chamar('POST', '/grupos-tributarios', tokA, { ...grupo, csosn: '' });
      assert.equal(semCsosn.status, 400);
      assert.equal(semCsosn.corpo.campos.csosn, 'Campo obrigatório');
      assert.equal(semCsosn.corpo.campos.cstIcms, undefined, 'CST ICMS não é exigido no Simples');
      const invalido = await chamar('POST', '/grupos-tributarios', tokA, { ...grupo, cfopInterno: '6102', cfopExterno: '1102', cstPis: '50', csosn: '999' });
      assert.equal(invalido.status, 400);
      assert.match(invalido.corpo.campos.cfopInterno, /começa por 5/);
      assert.match(invalido.corpo.campos.cfopExterno, /começa por 6/);
      assert.match(invalido.corpo.campos.cstPis, /não é de saída/, 'CST PIS 50 é de entrada');
      assert.match(invalido.corpo.campos.csosn, /inexistente/);
      const criado = await chamar('POST', '/grupos-tributarios', tokA, grupo);
      assert.equal(criado.status, 201, JSON.stringify(criado.corpo));
      assert.equal(criado.corpo.aliquotaPis, 0.65);
      assert.equal(criado.corpo.mva, 140, 'MVA pode passar de 100%');
      assert.equal(criado.corpo.aliquotaIcms, 0);
      assert.equal((await chamar('POST', '/grupos-tributarios', tokA, { ...grupo, nome: 'revenda VAREJO' })).status, 409, 'nome sem repetir');
      assert.equal((await chamar('POST', '/grupos-tributarios', tokA, { ...grupo, nome: 'REVENDA TRIBUTADA' })).status, 409, 'nem o de referência');
      // IPI é opcional (só contribuinte do IPI informa)
      const semIpi = await chamar('POST', '/grupos-tributarios', tokA, { ...grupo, nome: 'Sem IPI', cstIpi: '' });
      assert.equal(semIpi.status, 201, JSON.stringify(semIpi.corpo));
      assert.equal(semIpi.corpo.cstIpi, '');
      assert.equal((await chamar('DELETE', `/grupos-tributarios/${semIpi.corpo.id}`, tokA)).status, 204);
      // CST ICMS (sem a origem) também é conferido quando informado
      assert.equal((await chamar('PUT', `/grupos-tributarios/${criado.corpo.id}`, tokA, { ...grupo, cstIcms: '99' })).corpo.campos.cstIcms, 'Código inexistente ou encerrado');
      const comCst = await chamar('PUT', `/grupos-tributarios/${criado.corpo.id}`, tokA, { ...grupo, cstIcms: '00', aliquotaIcms: 18 });
      assert.equal(comCst.status, 200, JSON.stringify(comCst.corpo));
      assert.equal(comCst.corpo.cstIcms, '00');
      // Cada empresa vê só os seus grupos
      assert.deepEqual((await chamar('GET', '/grupos-tributarios', tokB2)).corpo.grupos.map((g: { nome: string }) => g.nome), ['Revenda com substituição tributária', 'Revenda tributada'], 'só os da própria empresa');
      assert.equal((await chamar('DELETE', `/grupos-tributarios/${criado.corpo.id}`, tokB2)).status, 404);
      assert.equal((await chamar('GET', '/grupos-tributarios', tokA)).corpo.grupos.length, 3);
      assert.equal((await chamar('DELETE', `/grupos-tributarios/${criado.corpo.id}`, tokA)).status, 204);
      assert.equal((await chamar('GET', '/grupos-tributarios', tokA)).corpo.grupos.length, 2);
    } finally {
      fonte.close();
      Object.assign(env, urlsOriginais);
    }

    assert.equal((await chamar('DELETE', '/certificado', tokA)).status, 204);
    assert.equal((await chamar('GET', '/certificado', tokA)).corpo.configurado, false);
  });

  await passo('ERP: produtos, cadastros do estoque e variações (opções escolhidas por produto; exclusão bloqueada em uso)', async () => {
    // Empresa já vem com as unidades, mas sem categorias (a empresa cadastra as dela)
    assert.deepEqual((await chamar('GET', '/estoque/categorias', tokA)).corpo, [], 'empresa nasce sem categorias');
    const uns = (await chamar('GET', '/estoque/unidades', tokA)).corpo as { id: string; sigla: string; descricao: string }[];
    assert.ok(uns.some((u) => u.sigla === 'UN' && u.descricao === 'Unidade'));
    assert.equal((await chamar('POST', '/estoque/unidades', tokA, { sigla: ' un ', descricao: 'Outra' })).status, 409, 'sigla sem repetir');
    const novaCat = await chamar('POST', '/estoque/categorias', tokA, { nome: 'Mercadoria para Revenda' });
    assert.equal(novaCat.status, 201, JSON.stringify(novaCat.corpo));
    const revenda = novaCat.corpo.id as string;
    assert.equal((await chamar('POST', '/estoque/categorias', tokA, { nome: 'mercadoria para revenda' })).status, 409, 'nome sem repetir');

    // Variações: cadastro com opções em ordem; tipo pizza exige prefixo
    const semPrefixo = await chamar('POST', '/estoque/variacoes', tokA, { descricao: 'Tamanho pizza', rateiaSabores: true, opcoes: [{ nome: 'Pequena' }] });
    assert.equal(semPrefixo.corpo.campos.prefixo, 'Campo obrigatório');
    const pizza = await chamar('POST', '/estoque/variacoes', tokA, {
      descricao: 'Tamanho pizza', rateiaSabores: true, prefixo: 'Pizza', opcoes: [{ nome: 'Pequena' }, { nome: 'Média' }, { nome: 'Grande', qtdSabores: 2 }],
    });
    assert.equal(pizza.status, 201, JSON.stringify(pizza.corpo));
    assert.deepEqual(pizza.corpo.opcoes.map((o: { nome: string; qtdSabores: number }) => `${o.nome}:${o.qtdSabores}`), ['Pequena:1', 'Média:1', 'Grande:2']);
    const tam = (await chamar('POST', '/estoque/variacoes', tokA, { descricao: 'Tamanho', opcoes: ['37', '38', '39', '40'].map((nome) => ({ nome })) })).corpo;
    const cor = (await chamar('POST', '/estoque/variacoes', tokA, { descricao: 'Cor', opcoes: [{ nome: 'Azul' }, { nome: 'Preto' }] })).corpo;
    assert.equal((await chamar('POST', '/estoque/variacoes', tokA, { descricao: 'COR', opcoes: [{ nome: 'x' }] })).status, 409);
    assert.equal((await chamar('POST', '/estoque/variacoes', tokA, { descricao: 'Voltagem', opcoes: [{ nome: '110' }, { nome: '110' }] })).corpo.campos['opcoes.1.nome'], 'Opção repetida');
    const op = (v: { opcoes: { id: string; nome: string }[] }, nome: string) => v.opcoes.find((o) => o.nome === nome)!.id;

    // Produto simples
    const simples = await chamar('POST', '/produtos', tokA, { nome: 'COCA LATA', valor: 6.5, categoriaId: revenda, unidade: 'Unidade (UN)', estoque: 10, custoAtual: 3, metodoPreco: 'markup', markup: 116.67, descricao: '<p onclick="x()">Gelada <script>x</script></p>' });
    assert.equal(simples.status, 201, JSON.stringify(simples.corpo));
    const coca = simples.corpo;
    assert.equal(coca.estoque, 0, 'o cadastro não dá saldo inicial (estoque entra por movimentação)');
    assert.equal(coca.descricao, '<p>Gelada </p>', 'descrição limpa');
    assert.ok(Number.isInteger(coca.codigo) && coca.codigo > 0, 'código sequencial da empresa');

    // Com variação: só 38 e 39 do Tamanho × Azul e Preto → grade com 4 linhas
    const combinacoes = [['38', 'Azul'], ['38', 'Preto'], ['39', 'Azul'], ['39', 'Preto']].map(([t, c], i) => ({ combinacao: [op(tam, t), op(cor, c)], ean: `789000000000${i}`, valor: 199.9, estoque: i }));
    const corpoTenis = {
      nome: 'TENIS', formato: 'variacao', valor: 199.9, categoriaId: revenda, ncm: '64029990', unidade: 'Par (PR)', estoque: 50,
      variacoes: [{ variacaoId: tam.id, opcoes: [op(tam, '38'), op(tam, '39')] }, { variacaoId: cor.id, opcoes: [op(cor, 'Azul'), op(cor, 'Preto')] }],
      grade: combinacoes,
    };
    const faltaLinha = await chamar('POST', '/produtos', tokA, { ...corpoTenis, grade: combinacoes.slice(1) });
    assert.equal(faltaLinha.status, 400, 'toda combinação precisa da linha');
    const tenis = await chamar('POST', '/produtos', tokA, corpoTenis);
    assert.equal(tenis.status, 201, JSON.stringify(tenis.corpo));
    type Item = { id: string; combinacao: string[]; ean?: string; valor: number; estoque: number; ativo: boolean; custoMedio?: number };
    type P = { id: string; codigo: number; nome: string; estoque: number; unidade?: string; variacoes?: { variacaoId: string; opcoes: string[] }[]; grade?: Item[] };
    const pai = tenis.corpo as P;
    assert.equal(pai.codigo, coca.codigo + 1, 'a grade não consome a sequência dos produtos');
    assert.equal(pai.estoque, 0, 'produto com variação não tem saldo próprio');
    assert.deepEqual(pai.variacoes, corpoTenis.variacoes);
    assert.equal(pai.grade!.length, 4);
    assert.deepEqual(pai.grade!.map((g) => g.ean), ['7890000000000', '7890000000001', '7890000000002', '7890000000003'], 'na ordem das opções');
    const azul38 = pai.grade![0];
    assert.deepEqual(azul38.combinacao, [op(tam, '38'), op(cor, 'Azul')]);
    assert.ok(pai.grade!.every((g) => g.estoque === 0), 'a linha nova da grade também nasce sem saldo');
    // Precificação da linha: custo próprio e preço manual ficam gravados
    const comPreco = await chamar('PUT', `/produtos/${pai.id}`, tokA, {
      ...corpoTenis,
      custoAtual: 50, metodoPreco: 'markup', markup: 100,
      grade: combinacoes.map((f, i) => (i === 1 ? { ...f, custoAtual: 60, valor: 120 } : i === 2 ? { ...f, valor: 150, valorManual: true } : f)),
    });
    assert.equal(comPreco.status, 200, JSON.stringify(comPreco.corpo));
    const linhas = (comPreco.corpo as P).grade as (Item & { custoAtual?: number; valorManual?: boolean })[];
    assert.deepEqual([linhas[1].custoAtual, linhas[1].valor, linhas[1].valorManual], [60, 120, undefined]);
    assert.deepEqual([linhas[2].custoAtual, linhas[2].valor, linhas[2].valorManual], [undefined, 150, true]);
    // Ficha técnica por variação: cada linha grava a sua; insumo de ficha de variação não pode ser excluído
    const fichaDe = (q: number) => ({ rendimento: 1, nos: [{ id: 'i1', tipo: 'insumo', produtoId: coca.id, quantidade: q }] });
    const comFicha = await chamar('PUT', `/produtos/${pai.id}`, tokA, {
      ...corpoTenis,
      grade: combinacoes.map((f, i) => (i === 0 ? { ...f, fichaTecnica: fichaDe(1) } : i === 3 ? { ...f, fichaTecnica: fichaDe(2.5) } : f)),
    });
    assert.equal(comFicha.status, 200, JSON.stringify(comFicha.corpo));
    const fichas = ((comFicha.corpo as P).grade as (Item & { fichaTecnica?: { nos: { quantidade: number }[] } })[]).map((g) => g.fichaTecnica?.nos[0].quantidade);
    assert.deepEqual(fichas, [1, undefined, undefined, 2.5], 'a ficha é de cada variação');
    const excluirInsumo = await chamar('POST', '/produtos/excluir', tokA, { ids: [coca.id] });
    assert.equal(excluirInsumo.status, 409, 'insumo da ficha de uma variação');
    assert.match(excluirInsumo.corpo.erro, /ficha técnica de "TENIS"/);
    // Kit (combo): produto simples + uma variação (linha da grade) como itens próprios
    const linha39Preto = linhas[3].id;
    const corpoKit = { nome: 'COMBO ESPECIAL', formato: 'kit', valor: 230, kit: [{ produtoId: coca.id, quantidade: 1, valorUnitario: 6.5 }, { produtoId: pai.id, gradeId: linha39Preto, quantidade: 1, valorUnitario: 199.9 }] };
    const combo = await chamar('POST', '/produtos', tokA, corpoKit);
    assert.equal(combo.status, 201, JSON.stringify(combo.corpo));
    assert.deepEqual(combo.corpo.kit.map((i: { gradeId: string | null }) => i.gradeId), [null, linha39Preto]);
    assert.equal((await chamar('POST', '/produtos', tokA, { ...corpoKit, kit: [] })).status, 400, 'kit sem itens');
    assert.equal((await chamar('POST', '/produtos', tokA, { ...corpoKit, kit: [{ produtoId: pai.id, quantidade: 1 }] })).status, 400, 'produto com variação precisa da variação');
    assert.equal((await chamar('POST', '/produtos', tokA, { ...corpoKit, kit: [{ produtoId: combo.corpo.id, quantidade: 1 }] })).status, 400, 'kit dentro de kit');
    // Busca do PDV: o código exato vem primeiro; kit traz os componentes; ?ids= traz só os pedidos
    type Pdv = { itens: P[]; componentes: P[] };
    const pdvKit = (await chamar('GET', '/produtos/pdv?busca=combo', tokA)).corpo as Pdv;
    assert.deepEqual(pdvKit.itens.map((x) => x.nome), ['COMBO ESPECIAL']);
    assert.deepEqual(pdvKit.componentes.map((x) => x.id).sort(), [coca.id, pai.id].sort(), 'componentes do kit');
    assert.ok((pdvKit.componentes.find((x) => x.id === pai.id) as P & { grade: unknown[] }).grade.length > 0, 'componente com variação traz a grade');
    const pdvCodigo = (await chamar('GET', `/produtos/pdv?busca=${combo.corpo.codigo}`, tokA)).corpo as Pdv;
    assert.equal(pdvCodigo.itens[0].id, combo.corpo.id, 'código exato primeiro');
    const pdvZeros = (await chamar('GET', `/produtos/pdv?busca=00${combo.corpo.codigo}`, tokA)).corpo as Pdv;
    assert.equal(pdvZeros.itens[0]?.id, combo.corpo.id, 'código com zeros à esquerda (como aparece no PDV)');
    assert.deepEqual((await chamar('GET', '/produtos/pdv?busca=', tokA)).corpo, { itens: [], componentes: [] });
    assert.deepEqual(((await chamar('GET', '/produtos/pdv?busca=combo', tokB)).corpo as Pdv).itens, [], 'outra empresa não vê');
    const porIds = (await chamar('GET', `/produtos?ids=${coca.id},${combo.corpo.id}`, tokA)).corpo as P[];
    assert.deepEqual(porIds.map((x) => x.id).sort(), [coca.id, combo.corpo.id].sort());
    assert.equal((await chamar('GET', '/produtos?ids=abc', tokA)).status, 400);
    const excluirDoKit = await chamar('POST', '/produtos/excluir', tokA, { ids: [pai.id] });
    assert.equal(excluirDoKit.status, 409, 'produto que compõe um kit');
    assert.match(excluirDoKit.corpo.erro, /composição do kit "COMBO ESPECIAL"/);
    const semVariacaoDoKit = await chamar('PUT', `/produtos/${pai.id}`, tokA, {
      ...corpoTenis,
      variacoes: [corpoTenis.variacoes[0], { variacaoId: cor.id, opcoes: [op(cor, 'Azul')] }],
      grade: combinacoes.filter((_, i) => i % 2 === 0),
    });
    assert.equal(semVariacaoDoKit.status, 409, 'variação que compõe o kit não sai da grade');
    assert.equal((await chamar('POST', '/produtos/excluir', tokA, { ids: [combo.corpo.id] })).status, 200);
    const outro = (await chamar('POST', '/produtos', tokA, { nome: 'BONÉ', valor: 30 })).corpo as P;
    assert.equal(outro.codigo, combo.corpo.codigo + 1, 'a sequência segue depois do kit (excluído não devolve o código)');

    // Opção e variação em uso não podem ser excluídas
    const semO38 = await chamar('PUT', `/estoque/variacoes/${tam.id}`, tokA, { descricao: 'Tamanho', opcoes: tam.opcoes.filter((o: { nome: string }) => o.nome !== '38') });
    assert.equal(semO38.status, 409);
    assert.match(semO38.corpo.erro, /A opção "38" está em uso em 1 produto/);
    assert.equal((await chamar('DELETE', `/estoque/variacoes/${cor.id}`, tokA)).status, 409);
    // Lista paginada da tela: a variação em uso traz quantos produtos a usam
    assert.ok(((await chamar('GET', '/estoque/variacoes/pagina?busca=cor', tokA)).corpo.itens as { id: string; produtos: number }[]).find((v) => v.id === cor.id)!.produtos > 0, 'variação em uso traz a quantidade de produtos');
    // Opção sem uso sai; reordenar e renomear (trocando nomes) funciona
    const reord = await chamar('PUT', `/estoque/variacoes/${tam.id}`, tokA, {
      descricao: 'Tamanho',
      opcoes: [{ id: op(tam, '39'), nome: '38' }, { id: op(tam, '38'), nome: '39' }, { nome: '41' }],
    });
    assert.equal(reord.status, 200, JSON.stringify(reord.corpo));
    assert.deepEqual(reord.corpo.opcoes.map((o: { nome: string }) => o.nome), ['38', '39', '41']);
    // Categoria e unidade em uso
    assert.equal((await chamar('DELETE', `/estoque/categorias/${revenda}`, tokA)).status, 409);
    const un = uns.find((u) => u.sigla === 'UN')!;
    assert.match((await chamar('DELETE', `/estoque/unidades/${un.id}`, tokA)).corpo.erro, /há 1 produto vinculado/);
    // Renomear a unidade atualiza o produto
    assert.equal((await chamar('PUT', `/estoque/unidades/${un.id}`, tokA, { sigla: 'UND', descricao: 'Unidade' })).status, 200);

    // Saldo e custo na linha da grade (aqui o teste é do cadastro: o saldo vai direto no banco, sem extrato)
    await pool.query('update estoque_produto_grade set estoque = 5, custo_medio = 80 where id = $1', [azul38.id]);
    const linha38 = (((await chamar('GET', `/produtos?ids=${pai.id}`, tokA)).corpo as P[])[0].grade as Item[]).find((g) => g.id === azul38.id)!;
    assert.deepEqual([linha38.estoque, linha38.custoMedio], [5, 80]);
    const semLinha = await chamar('POST', '/estoque/movimentacoes', tokA, { data: '2026-11-01', itens: [{ produtoId: pai.id, tipo: 'entrada', quantidade: 1 }] });
    assert.equal(semLinha.status, 400, 'sem variação, não há onde lançar');

    // Tira o Preto: as linhas Preto saem; a 38 Azul continua a mesma (com o saldo)
    const soAzul = await chamar('PUT', `/produtos/${pai.id}`, tokA, {
      ...corpoTenis,
      variacoes: [corpoTenis.variacoes[0], { variacaoId: cor.id, opcoes: [op(cor, 'Azul')] }],
      grade: combinacoes.filter((_, i) => i % 2 === 0).map((f) => ({ ...f, valor: 210 })),
    });
    assert.equal(soAzul.status, 200, JSON.stringify(soAzul.corpo));
    const grade2 = (soAzul.corpo as P).grade!;
    assert.deepEqual(grade2.map((g) => g.ean).sort(), ['7890000000000', '7890000000002']);
    assert.ok(grade2.every((g) => g.valor === 210));
    assert.equal(grade2.find((g) => g.id === azul38.id)!.estoque, 5, 'a linha que ficou é a mesma, com o saldo (o cadastro não muda o saldo)');
    // Agora o Preto não é mais usado por nenhum produto: pode sair da variação
    assert.equal((await chamar('PUT', `/estoque/variacoes/${cor.id}`, tokA, { descricao: 'Cor', opcoes: [{ id: op(cor, 'Azul'), nome: 'Azul' }] })).status, 200);

    // A rota de saldos do navegador não lança mais (o estoque da compra e da OS é lançado pelo servidor, com o extrato):
    // uma tela aberta antes da atualização recebe 410 em vez de lançar de novo
    const saldos = await chamar('POST', '/produtos/saldos', tokA, [{ id: coca.id, estoque: 1 }]);
    assert.equal(saldos.status, 410, JSON.stringify(saldos.corpo));
    assert.match(saldos.corpo.erro, /Atualize a página/);
    // Atualizar preço de venda em lote: preço, custo e markup do produto; preço próprio na linha da grade
    const precos = await chamar('POST', '/produtos/precos', tokA, [
      { id: coca.id, valor: 7.9, custoAtual: 3.1, metodoPreco: 'markup', markup: 154.84, margemDesejada: null },
      { id: pai.id, gradeId: azul38.id, valor: 219.9, valorManual: true },
    ]);
    assert.equal(precos.status, 200, JSON.stringify(precos.corpo));
    const cocaP = (precos.corpo as P[]).find((p) => p.id === coca.id)! as P & { valor: number; markup?: number; custoAtual?: number; metodoPreco?: string };
    assert.deepEqual([cocaP.valor, cocaP.custoAtual, cocaP.metodoPreco, cocaP.markup], [7.9, 3.1, 'markup', 154.84]);
    const linhaP = ((precos.corpo as P[]).find((p) => p.id === pai.id)!.grade as (Item & { valorManual?: boolean })[]).find((g) => g.id === azul38.id)!;
    assert.deepEqual([linhaP.valor, linhaP.valorManual], [219.9, true]);
    assert.equal((await chamar('POST', '/produtos/precos', tokA, [{ id: coca.id, valor: -1 }])).status, 400, 'preço negativo');
    assert.equal((await chamar('POST', '/produtos/precos', tokB, [{ id: coca.id, valor: 1 }])).status, 404, 'outra empresa não altera');

    // Edição parcial (conversão de unidade criada na compra)
    const parcial = await chamar('PATCH', `/produtos/${coca.id}`, tokA, { conversaoAtiva: true, conversoes: [{ id: 'c1', unidadeCompra: 'Caixa (CX)', fator: 12 }] });
    assert.equal(parcial.corpo.conversoes[0].fator, 12);

    // Lista: cada empresa vê só os seus
    const lista = (await chamar('GET', '/produtos', tokA)).corpo as P[];
    assert.equal(lista.length, 3, 'a grade fica dentro do produto');
    assert.equal(lista.find((p) => p.id === coca.id)!.unidade, 'Unidade (UND)', 'unidade renomeada no produto');
    assert.deepEqual((await chamar('GET', '/produtos', tokB)).corpo, []);
    assert.equal((await chamar('PUT', `/produtos/${coca.id}`, tokB, { nome: 'x' })).status, 404);

    // Lista paginada: contadores por aba (formato), página, busca, Mais filtros e ordem no banco
    type Pag = { itens: (P & { formato: string; valor: number })[]; total: number; contagens: Record<string, number>; existe: boolean };
    const pag1 = (await chamar('GET', '/produtos/pagina?limite=1', tokA)).corpo as Pag;
    assert.equal(pag1.contagens.todos, 3);
    assert.equal(pag1.total, 3);
    assert.equal(pag1.itens.length, 1, 'só a página pedida');
    assert.equal(pag1.existe, true);
    const soVariacao = (await chamar('GET', '/produtos/pagina?aba=variacao', tokA)).corpo as Pag;
    assert.equal(soVariacao.total, pag1.contagens.variacao);
    assert.ok(soVariacao.itens.every((p) => p.formato === 'variacao' && (p.grade as unknown[]).length > 0), 'com variação vem com a grade');
    const busca = (await chamar('GET', `/produtos/pagina?busca=${encodeURIComponent(coca.nome)}`, tokA)).corpo as Pag;
    assert.deepEqual(busca.itens.map((p) => p.id), [coca.id]);
    assert.equal(busca.contagens.todos, 1, 'contadores seguem a busca');
    const porCodigo = (await chamar('GET', `/produtos/pagina?busca=${coca.codigo}`, tokA)).corpo as Pag;
    assert.ok(porCodigo.itens.some((p) => p.id === coca.id), 'busca pelo código');
    const kits = (await chamar('GET', '/produtos/pagina?formato=kit,simples', tokA)).corpo as Pag;
    assert.ok(kits.itens.every((p) => ['kit', 'simples'].includes(p.formato as string)));
    const desc = (await chamar('GET', '/produtos/pagina?ordem=valor&direcao=desc', tokA)).corpo as Pag;
    assert.deepEqual(desc.itens.map((p) => p.valor), [...desc.itens.map((p) => p.valor as number)].sort((a, b) => b - a));
    const vazioB = (await chamar('GET', '/produtos/pagina', tokB)).corpo as Pag;
    assert.equal(vazioB.existe, false, 'outra empresa não vê os produtos');
    assert.equal(vazioB.total, 0);

    // Inativar e excluir (o produto com variação leva as variações)
    assert.equal((await chamar('POST', '/produtos/ativo', tokA, { ids: [coca.id], ativo: false })).status, 204);
    const excl = await chamar('POST', '/produtos/excluir', tokA, { ids: [pai.id] });
    assert.deepEqual(excl.corpo.removidos, [pai.id]);
    assert.equal((await chamar('DELETE', `/estoque/variacoes/${cor.id}`, tokA)).status, 204, 'sem uso, a variação pode ser excluída');
    const restantes = (await chamar('GET', '/produtos', tokA)).corpo as (P & { ativo: boolean })[];
    assert.deepEqual(restantes.map((p) => [p.nome, p.ativo]), [['BONÉ', true], ['COCA LATA', false]]);
  });

  await passo('ERP: movimentações manuais de estoque (entrada/saída por produto, saldo na mesma transação; editar/excluir a movimentação inteira desfazem)', async () => {
    type Mov = { id: string; grupoId: string; tipo: string; produtoId: string; quantidade: number; produtoNome: string; descricao: string };
    type R = { movimentacoes: Mov[]; produtos: { id: string; estoque: number }[] };
    const farinha = (await chamar('POST', '/produtos', tokA, { nome: 'FARINHA', formato: 'materia-prima' })).corpo as { id: string };
    const acucar = (await chamar('POST', '/produtos', tokA, { nome: 'AÇÚCAR', formato: 'materia-prima' })).corpo as { id: string };
    const sal = (await chamar('POST', '/produtos', tokA, { nome: 'SAL', formato: 'materia-prima' })).corpo as { id: string };
    const saldo = (r: R, id: string) => r.produtos.find((p) => p.id === id)!.estoque;
    const estoque = async (id: string) => ((await chamar('GET', '/produtos', tokA)).corpo as { id: string; estoque: number }[]).find((p) => p.id === id)!.estoque;

    // Balanço: um produto entra e outro sai na mesma movimentação
    const bal = await chamar('POST', '/estoque/movimentacoes', tokA, {
      data: '2026-11-01',
      descricao: 'Balanço',
      itens: [
        { produtoId: farinha.id, tipo: 'entrada', quantidade: 10 },
        { produtoId: acucar.id, tipo: 'saida', quantidade: 2.5 },
      ],
    });
    assert.equal(bal.status, 201, JSON.stringify(bal.corpo));
    const r = bal.corpo as R;
    assert.equal(r.movimentacoes.length, 2);
    const grupo = r.movimentacoes[0].grupoId;
    assert.ok(r.movimentacoes.every((m) => m.grupoId === grupo), 'mesmo grupo');
    assert.deepEqual([saldo(r, farinha.id), saldo(r, acucar.id)], [10, -2.5]);

    // Validação: quantidade, ajuste de custo não existe, produto repetido
    assert.equal((await chamar('POST', '/estoque/movimentacoes', tokA, { data: '2026-11-01', itens: [{ produtoId: farinha.id, tipo: 'entrada', quantidade: 0 }] })).status, 400);
    assert.equal((await chamar('POST', '/estoque/movimentacoes', tokA, { data: '2026-11-01', itens: [{ produtoId: farinha.id, tipo: 'ajuste', custoNovo: 4.5 }] })).status, 400, 'ajuste de custo médio não existe');
    const repetido = await chamar('POST', '/estoque/movimentacoes', tokA, {
      data: '2026-11-01',
      itens: [{ produtoId: farinha.id, tipo: 'entrada', quantidade: 1 }, { produtoId: farinha.id, tipo: 'saida', quantidade: 1 }],
    });
    assert.equal(repetido.status, 400);

    // Editar a movimentação inteira: farinha vira saída de 3, sai o açúcar, entra o sal
    const ed = await chamar('PUT', `/estoque/movimentacoes/${grupo}`, tokA, {
      data: '2026-11-02',
      descricao: 'Corrigido',
      itens: [
        { produtoId: farinha.id, tipo: 'saida', quantidade: 3 },
        { produtoId: sal.id, tipo: 'entrada', quantidade: 4 },
      ],
    });
    assert.equal(ed.status, 200, JSON.stringify(ed.corpo));
    const re = ed.corpo as R;
    assert.ok(re.movimentacoes.every((m) => m.grupoId === grupo && m.descricao === 'Corrigido'));
    assert.deepEqual([saldo(re, farinha.id), saldo(re, acucar.id), saldo(re, sal.id)], [-3, 0, 4], 'o açúcar volta ao saldo de antes');

    // Lista e isolamento
    const lista = (await chamar('GET', '/estoque/movimentacoes', tokA)).corpo as Mov[];
    assert.deepEqual(lista.map((m) => m.produtoNome).sort(), ['FARINHA', 'SAL']);
    assert.deepEqual((await chamar('GET', '/estoque/movimentacoes', tokB)).corpo, []);
    assert.equal((await chamar('DELETE', `/estoque/movimentacoes/${grupo}`, tokB)).status, 404);

    // Produto com movimentação não é excluído
    const excl = await chamar('POST', '/produtos/excluir', tokA, { ids: [sal.id] });
    assert.equal(excl.status, 409);
    assert.match(excl.corpo.erro, /movimentações de estoque/);

    // Excluir a movimentação desfaz tudo
    const del = (await chamar('DELETE', `/estoque/movimentacoes/${grupo}`, tokA)).corpo as R;
    assert.deepEqual([saldo(del, farinha.id), saldo(del, sal.id)], [0, 0]);
    assert.deepEqual((await chamar('GET', '/estoque/movimentacoes', tokA)).corpo, []);

    // Importação do navegador: registra sem mexer no saldo (o efeito da antiga já está nele: o navegador aplicou na
    // época — simulado direto no banco); repetida é ignorada
    const antiga = { id: randomUUID(), grupoId: randomUUID(), tipo: 'entrada', data: '2026-10-01', descricao: '', produtoId: acucar.id, quantidade: 5 };
    await pool.query('update estoque_produtos set estoque = estoque + 5 where id = $1', [acucar.id]);
    const imp = await chamar('POST', '/estoque/movimentacoes/importar', tokA, {
      movimentacoes: [antiga, { ...antiga, id: randomUUID(), produtoId: randomUUID() }, { ...antiga, id: randomUUID(), tipo: 'ajuste', quantidade: 0 }],
    });
    assert.deepEqual(imp.corpo, { importadas: 1 }, 'a de produto inexistente e o ajuste de custo antigo ficam de fora');
    assert.deepEqual((await chamar('POST', '/estoque/movimentacoes/importar', tokA, { movimentacoes: [antiga] })).corpo, { importadas: 0 });
    assert.equal(await estoque(acucar.id), 5, 'importar não muda o saldo');
  });

  await passo('ERP: importação de produtos por planilha (válidas viram produtos; estoque por movimentação; erros por linha)', async () => {
    type P = { id: string; nome: string; estoque: number; valor: number; custoAtual?: number; custoMedio?: number; unidade: string; ean: string; ncm: string; cest: string; categoriaId: string | null; codigo: number };
    const antes = (await chamar('GET', '/produtos', tokA)).corpo as P[];
    const r = await chamar('POST', '/produtos/importar', tokA, {
      arquivo: 'produtos.xlsx',
      data: '2026-11-05',
      linhas: [
        { linha: 2, nome: 'PLANILHA ARROZ 5KG', quantidade: 35, custo: 500, preco: '1.000,50', ean: 7891000000017, unidade: 'unidade', ncm: '1006.30.21', categoria: 'Grãos da planilha', cest: 100200, grupoTributario: 'revenda TRIBUTADA' },
        { linha: 3, nome: 'PLANILHA FEIJAO', quantidade: '', custo: '', preco: 8, unidade: '', categoria: 'GRAOS DA PLANILHA', cclasstrib: 1 },
        { linha: 4, nome: '', quantidade: 'abc', preco: 'xyz', ean: '7891000000017', unidade: 'Caixote', ncm: '123', cest: '12', cclasstrib: '12', grupoTributario: 'Grupo que não existe' },
        { linha: 5, nome: 'PLANILHA REPETIDO', ean: '7891000000017', quantidade: -1 },
      ],
    });
    assert.equal(r.status, 200, JSON.stringify(r.corpo));
    assert.equal(r.corpo.importados, 2, JSON.stringify(r.corpo));
    const erros = r.corpo.erros as { linha: number; mensagens: string[] }[];
    assert.deepEqual(erros.map((e) => e.linha), [4, 5]);
    const e4 = erros[0].mensagens.join(' | ');
    for (const t of [/Nome do produto deve ser obrigatoriamente/, /Quantidade em estoque deve conter somente números/, /Preço de venda deve conter somente números/, /se repete na linha 2/, /Caixote não está cadastrada/, /NCM deve ter 8 dígitos/, /CEST deve ter sete dígitos/, /cClassTrib\) deve ter seis dígitos/, /grupo tributário Grupo que não existe não está cadastrado/])
      assert.match(e4, t);
    assert.match(erros[1].mensagens.join(' | '), /não pode ser negativa/);

    const depois = (await chamar('GET', '/produtos', tokA)).corpo as P[];
    assert.equal(depois.length, antes.length + 2);
    const arroz = depois.find((p) => p.nome === 'PLANILHA ARROZ 5KG')!;
    const feijao = depois.find((p) => p.nome === 'PLANILHA FEIJAO')!;
    assert.deepEqual([arroz.estoque, arroz.valor, arroz.custoAtual, arroz.ean, arroz.ncm, arroz.cest], [35, 1000.5, 500, '7891000000017', '10063021', '01.002.00']);
    const grupos = (await chamar('GET', '/grupos-tributarios', tokA)).corpo.grupos as { id: string; nome: string }[];
    assert.equal((arroz as P & { grupoTributarioId?: string }).grupoTributarioId, grupos.find((g) => g.nome === 'Revenda tributada')?.id, 'o grupo tributário pelo nome, sem maiúscula');
    assert.ok(!(feijao as P & { grupoTributarioId?: string }).grupoTributarioId, 'sem grupo na planilha, sem grupo');
    assert.ok(!arroz.custoMedio, 'o custo da planilha é o custo atual; o custo médio só muda pela compra');
    assert.match(arroz.unidade, /^Unidade \(/, 'a unidade pela descrição, com o rótulo do cadastro');
    assert.match(feijao.unidade, /Unidade/, 'sem unidade, usa a Unidade');
    assert.equal(feijao.estoque, 0);
    assert.equal((feijao as P & { cclasstrib?: string }).cclasstrib, '000001', 'o cClassTrib que o Excel guardou como número volta com os zeros');
    assert.ok(arroz.categoriaId && arroz.categoriaId === feijao.categoriaId, 'a categoria nova é criada uma vez e achada sem acento/maiúscula');
    assert.ok(arroz.codigo > 0 && feijao.codigo > 0 && arroz.codigo !== feijao.codigo, 'código sequencial de cada um');

    // O estoque entrou por uma movimentação de entrada (a origem do saldo)
    const movs = (await chamar('GET', '/estoque/movimentacoes', tokA)).corpo as { produtoId: string; tipo: string; quantidade: number; descricao: string }[];
    const doArroz = movs.filter((m) => m.produtoId === arroz.id);
    assert.deepEqual(doArroz.map((m) => [m.tipo, m.quantidade, m.descricao]), [['entrada', 35, 'Importação da planilha produtos.xlsx']]);
    assert.ok(!movs.some((m) => m.produtoId === feijao.id), 'sem quantidade, sem movimentação');

    // O EAN agora é de um produto: outra importação com ele é recusada; outra empresa não vê nada
    const outra = await chamar('POST', '/produtos/importar', tokA, { arquivo: 'x.xlsx', data: '2026-11-05', linhas: [{ linha: 2, nome: 'PLANILHA OUTRO', ean: '7891000000017' }] });
    assert.equal(outra.corpo.importados, 0);
    assert.match(outra.corpo.erros[0].mensagens[0], /já está cadastrado no produto PLANILHA ARROZ 5KG/);
    assert.ok(!((await chamar('GET', '/produtos', tokB)).corpo as P[]).some((p) => p.nome.startsWith('PLANILHA')));
    assert.equal((await chamar('POST', '/produtos/importar', tokA, { arquivo: '', data: '2026-11-05', linhas: [] })).status, 400);
  });

  await passo('ERP: estoque mínimo e máximo gravados no produto (mínimo maior que o máximo → 400; sem saldo próprio, não grava)', async () => {
    const p = await chamar('POST', '/produtos', tokA, { nome: 'COM MINIMO', estoqueMinimo: 5, estoqueMaximo: 50.5 });
    assert.equal(p.status, 201, JSON.stringify(p.corpo));
    assert.deepEqual([p.corpo.estoqueMinimo, p.corpo.estoqueMaximo], [5, 50.5]);
    const ed = await chamar('PUT', `/produtos/${p.corpo.id}`, tokA, { nome: 'COM MINIMO', estoqueMinimo: 2 });
    assert.deepEqual([ed.corpo.estoqueMinimo, ed.corpo.estoqueMaximo], [2, undefined], 'máximo vazio volta a não informado');
    const lista = (await chamar('GET', '/produtos', tokA)).corpo as { id: string; estoqueMinimo?: number }[];
    assert.equal(lista.find((x) => x.id === p.corpo.id)!.estoqueMinimo, 2);
    const invertido = await chamar('POST', '/produtos', tokA, { nome: 'INVERTIDO', estoqueMinimo: 10, estoqueMaximo: 5 });
    assert.equal(invertido.status, 400);
    assert.ok(invertido.corpo.campos.estoqueMinimo);
    assert.equal((await chamar('POST', '/produtos', tokA, { nome: 'NEGATIVO', estoqueMinimo: -1 })).status, 400);
    const semControle = await chamar('POST', '/produtos', tokA, { nome: 'PIZZA', controlaEstoque: false, estoqueMinimo: 3 });
    assert.equal(semControle.corpo.estoqueMinimo, undefined, 'sem controle de estoque não tem mínimo');
  });

  await passo('ERP: balança no produto (próximo código = maior + 1, código único por empresa, peso/peça, validade e tara; só produto simples)', async () => {
    const prox1 = await chamar('GET', '/produtos/balanca/proximo-codigo', tokA);
    assert.equal(prox1.status, 200, JSON.stringify(prox1.corpo));
    assert.equal(prox1.corpo.codigo, 1, 'sem produto na balança, começa em 1');
    const carne = await chamar('POST', '/produtos', tokA, { nome: 'ALCATRA KG', codigoBalanca: 15, balancaTipo: 'peso', balancaValidadeDias: 3, balancaTara: 0.0156 });
    assert.equal(carne.status, 201, JSON.stringify(carne.corpo));
    assert.deepEqual([carne.corpo.codigoBalanca, carne.corpo.balancaTipo, carne.corpo.balancaValidadeDias, carne.corpo.balancaTara], [15, 'peso', 3, 0.016], 'tara com 3 casas');
    assert.equal((await chamar('GET', '/produtos/balanca/proximo-codigo', tokA)).corpo.codigo, 16, 'maior + 1');
    const repetido = await chamar('POST', '/produtos', tokA, { nome: 'PICANHA KG', codigoBalanca: 15 });
    assert.equal(repetido.status, 409, 'código de balança repetido');
    assert.ok(repetido.corpo.campos.codigoBalanca);
    // Editar o próprio produto com o mesmo código vale; outra empresa usa o mesmo código à vontade
    const ed = await chamar('PUT', `/produtos/${carne.corpo.id}`, tokA, { nome: 'ALCATRA KG', codigoBalanca: 15, balancaTipo: 'peca' });
    assert.equal(ed.status, 200, JSON.stringify(ed.corpo));
    assert.deepEqual([ed.corpo.balancaTipo, ed.corpo.balancaValidadeDias, ed.corpo.balancaTara], ['peca', undefined, undefined]);
    assert.equal((await chamar('POST', '/produtos', tokB, { nome: 'ALCATRA B', codigoBalanca: 15 })).status, 201, 'outra empresa pode usar o 15');
    assert.equal((await chamar('GET', '/produtos/balanca/proximo-codigo', tokB)).corpo.codigo, 16);
    // Validações e regras
    assert.equal((await chamar('POST', '/produtos', tokA, { nome: 'X', codigoBalanca: 1.5 })).status, 400, 'só inteiro');
    assert.equal((await chamar('POST', '/produtos', tokA, { nome: 'X', codigoBalanca: 1000000 })).status, 400, 'até 6 dígitos');
    assert.equal((await chamar('POST', '/produtos', tokA, { nome: 'X', codigoBalanca: 20, balancaTara: -1 })).status, 400, 'tara negativa');
    const semCodigo = await chamar('POST', '/produtos', tokA, { nome: 'SEM BALANCA', balancaTipo: 'peca', balancaValidadeDias: 5 });
    assert.deepEqual([semCodigo.corpo.codigoBalanca, semCodigo.corpo.balancaTipo], [undefined, undefined], 'sem código não vai para a balança');
    const kit = await chamar('PUT', `/produtos/${carne.corpo.id}`, tokA, { nome: 'ALCATRA KG', formato: 'materia-prima', codigoBalanca: 15 });
    assert.equal(kit.corpo.codigoBalanca, undefined, 'fora do produto simples, sai da balança');
    assert.equal((await chamar('POST', '/produtos', tokA, { nome: 'PICANHA KG', codigoBalanca: 15 })).status, 201, 'código liberado volta a poder ser usado');
  });

  await passo('ERP: periféricos — etiqueta da balança (posições validadas; produto pela etiqueta) e balanças (várias, nome único, isoladas por empresa)', async () => {
    const padrao = await chamar('GET', '/perifericos/etiqueta-balanca', tokA);
    assert.equal(padrao.status, 200, JSON.stringify(padrao.corpo));
    assert.deepEqual(padrao.corpo, { prefixo: '2', conteudo: 'preco', campo: 'codigo-balanca', posicaoCodigo: 2, tamanhoCodigo: 6, posicaoValor: 8, tamanhoValor: 5, configurada: false });
    const exemploPreco = { prefixo: '2', conteudo: 'preco', campo: 'codigo-balanca', posicaoCodigo: 2, tamanhoCodigo: 4, posicaoValor: 9, tamanhoValor: 4 };
    const salvo = await chamar('PUT', '/perifericos/etiqueta-balanca', tokA, exemploPreco);
    assert.equal(salvo.status, 200, JSON.stringify(salvo.corpo));
    assert.deepEqual(salvo.corpo, { ...exemploPreco, configurada: true });
    const sobrepoe = await chamar('PUT', '/perifericos/etiqueta-balanca', tokA, { ...exemploPreco, posicaoValor: 4 });
    assert.equal(sobrepoe.status, 400);
    assert.ok(sobrepoe.corpo.campos.posicaoValor, 'valor em cima do código');
    assert.ok((await chamar('PUT', '/perifericos/etiqueta-balanca', tokA, { ...exemploPreco, posicaoValor: 10, tamanhoValor: 4 })).corpo.campos.tamanhoValor, 'passa da posição 12');
    assert.ok((await chamar('PUT', '/perifericos/etiqueta-balanca', tokA, { ...exemploPreco, posicaoCodigo: 1 })).corpo.campos.posicaoCodigo, 'em cima do início (2)');
    assert.equal((await chamar('GET', '/perifericos/etiqueta-balanca', tokB)).corpo.configurada, false, 'B continua no padrão');

    // Produto da etiqueta: pelo código de balança ou pelo código do produto
    const pelaBalanca = await chamar('GET', '/produtos/balanca/etiqueta?campo=codigo-balanca&codigo=15', tokA);
    assert.equal(pelaBalanca.corpo?.nome, 'PICANHA KG', JSON.stringify(pelaBalanca.corpo));
    const peloCodigo = await chamar('GET', `/produtos/balanca/etiqueta?campo=codigo&codigo=${pelaBalanca.corpo.codigo}`, tokA);
    assert.equal(peloCodigo.corpo?.id, pelaBalanca.corpo.id);
    assert.equal((await chamar('GET', '/produtos/balanca/etiqueta?campo=codigo-balanca&codigo=9999', tokA)).corpo, null, 'sem produto: null');

    // Balanças
    const toledo = await chamar('POST', '/perifericos/balancas', tokA, { nome: 'Balança do açougue', modelo: 'toledo-mgv', diretorioArquivos: 'C:\\MGV7\\ARQUIVOS', diretorioSoftware: 'C:\\MGV7' });
    assert.equal(toledo.status, 201, JSON.stringify(toledo.corpo));
    const filizola = await chamar('POST', '/perifericos/balancas', tokA, { nome: 'Balança da padaria', modelo: 'filizola' });
    assert.equal(filizola.status, 201);
    assert.equal((await chamar('POST', '/perifericos/balancas', tokA, { nome: 'BALANÇA DO AÇOUGUE', modelo: 'urano' })).status, 409, 'nome repetido');
    assert.equal((await chamar('POST', '/perifericos/balancas', tokA, { nome: 'X', modelo: 'inexistente' })).status, 400, 'modelo fora da lista');
    const ed = await chamar('PUT', `/perifericos/balancas/${filizola.corpo.id}`, tokA, { nome: 'Balança da padaria', modelo: 'urano', ativo: false });
    assert.deepEqual([ed.status, ed.corpo.modelo, ed.corpo.ativo], [200, 'urano', false]);
    const lista = (await chamar('GET', '/perifericos/balancas', tokA)).corpo as { nome: string; diretorioSoftware: string }[];
    assert.deepEqual(lista.map((b) => b.nome), ['Balança do açougue', 'Balança da padaria']);
    assert.equal(lista[0].diretorioSoftware, 'C:\\MGV7');
    assert.deepEqual((await chamar('GET', '/perifericos/balancas', tokB)).corpo, [], 'B não vê as balanças de A');
    assert.equal((await chamar('DELETE', `/perifericos/balancas/${toledo.corpo.id}`, tokB)).status, 404, 'B não exclui');
    assert.equal((await chamar('DELETE', `/perifericos/balancas/${toledo.corpo.id}`, tokA)).status, 204);
    assert.equal(((await chamar('GET', '/perifericos/balancas', tokA)).corpo as unknown[]).length, 1);
  });

  await passo('ERP: vínculo do produto com o fornecedor (código na nota + conversão); o cadastro do produto não apaga', async () => {
    const p = await chamar('POST', '/produtos', tokA, { nome: 'COCA COLA LATA 350ML', conversaoAtiva: true, conversoes: [{ id: 'cx12', unidadeCompra: 'Caixa (CX)', fator: 12 }] });
    assert.equal(p.status, 201, JSON.stringify(p.corpo));
    assert.equal(p.corpo.fornecedores, undefined, 'produto novo sem vínculo');
    const vinculos = [{ documento: '07526557000100', fornecedorId: '', codigo: '1687', conversaoId: 'cx12' }];
    const v = await chamar('PATCH', `/produtos/${p.corpo.id}`, tokA, { fornecedores: vinculos });
    assert.equal(v.status, 200, JSON.stringify(v.corpo));
    assert.deepEqual(v.corpo.fornecedores, [{ ...vinculos[0], combinacao: [] }]);
    assert.deepEqual([v.corpo.conversaoAtiva, v.corpo.conversoes?.length], [true, 1], 'gravar só o vínculo não apaga as conversões');
    // Editar o produto no cadastro (sem mandar os vínculos) mantém os vínculos
    const ed = await chamar('PUT', `/produtos/${p.corpo.id}`, tokA, { nome: 'COCA COLA LATA 350ML', valor: 5, conversaoAtiva: true, conversoes: p.corpo.conversoes });
    assert.equal(ed.status, 200, JSON.stringify(ed.corpo));
    assert.equal(ed.corpo.fornecedores?.[0]?.codigo, '1687', 'o cadastro não apaga os vínculos');
    assert.equal((await chamar('PATCH', `/produtos/${p.corpo.id}`, tokA, { fornecedores: [{ documento: '123', codigo: 'x' }] })).status, 400, 'documento inválido');
  });

  await passo('ERP: modelos de etiqueta (medidas, campos posicionados, cabe na folha, isolamento)', async () => {
    const corpo = {
      descricao: 'Gôndola 50x30',
      folhaLargura: 210,
      folhaAltura: 297,
      etiquetaLargura: 50,
      etiquetaAltura: 30,
      espacoHorizontal: 2,
      espacoVertical: 0,
      margemSuperior: 10,
      margemEsquerda: 5,
      campos: [
        { campo: 'descricao', x: 2, y: 2, largura: 46, fonte: 9, estilo: 'negrito', alinhamento: 'centro' },
        { campo: 'preco', x: 2, y: 20, largura: 46, fonte: 14, estilo: 'negrito', alinhamento: 'direita' },
        { campo: 'label1', x: 2, y: 26, largura: 46, fonte: 6, estilo: 'italico', alinhamento: 'esquerda', texto: 'Loja Teste' },
      ],
    };
    const novo = await chamar('POST', '/estoque/etiquetas-modelos', tokA, corpo);
    assert.equal(novo.status, 201, JSON.stringify(novo.corpo));
    assert.equal(novo.corpo.etiquetaLargura, 50);
    assert.equal(novo.corpo.campos.length, 3);
    assert.equal((await chamar('POST', '/estoque/etiquetas-modelos', tokA, corpo)).status, 409, 'descrição repetida');
    assert.equal((await chamar('POST', '/estoque/etiquetas-modelos', tokA, { ...corpo, descricao: 'Grande', etiquetaLargura: 300 })).status, 400, 'não cabe na folha');
    assert.equal((await chamar('POST', '/estoque/etiquetas-modelos', tokA, { ...corpo, descricao: 'Fora', campos: [{ ...corpo.campos[0], x: 80 }] })).status, 400, 'campo fora');
    const ed = await chamar('PUT', `/estoque/etiquetas-modelos/${novo.corpo.id}`, tokA, { ...corpo, descricao: 'Gôndola 50x30 (editado)' });
    assert.equal(ed.corpo.descricao, 'Gôndola 50x30 (editado)');
    type Mod = { id: string; descricao: string };
    const deB = (await chamar('GET', '/estoque/etiquetas-modelos', tokB)).corpo as Mod[];
    assert.equal(deB.length, 4, 'outra empresa só vê os seus pré-cadastrados');
    assert.ok(!deB.some((m) => m.id === novo.corpo.id), 'outra empresa não vê');
    assert.equal((await chamar('DELETE', `/estoque/etiquetas-modelos/${novo.corpo.id}`, tokB)).status, 404);
    assert.equal((await chamar('DELETE', `/estoque/etiquetas-modelos/${novo.corpo.id}`, tokA)).status, 204);
    // Pré-cadastrados (0066): 4 modelos, editáveis e excluíveis como os demais
    const lista = (await chamar('GET', '/estoque/etiquetas-modelos', tokA)).corpo as Mod[];
    assert.deepEqual(lista.map((m) => m.descricao).sort(), ['14 etiquetas por folha A4 (99,1 mm x 38,1 mm)', '21 etiquetas por folha A4 (63,5 mm x 38,1 mm)', 'Gôndola em rolo, 1 coluna (100 mm x 30 mm)', 'Rolo 3 colunas (33 mm x 22 mm)'].sort());
    const gondola = lista.find((m) => m.descricao.startsWith('Gôndola'))!;
    assert.equal((await chamar('DELETE', `/estoque/etiquetas-modelos/${gondola.id}`, tokA)).status, 204, 'pré-cadastrado se exclui');
    assert.equal(((await chamar('GET', '/estoque/etiquetas-modelos', tokA)).corpo as Mod[]).length, 3);
  });

  await passo('ERP: usuários e perfis de acesso (só administrador; limite do plano; sempre um administrador)', async () => {
    const perfis = (await chamar('GET', '/usuarios/perfis', tokA)).corpo as { id: string; nome: string; administrador: boolean; usuarios: number }[];
    assert.deepEqual(perfis.map((p) => p.nome), ['Administrador'], 'empresa nova: só o perfil Administrador');
    const admin = perfis.find((p) => p.administrador)!;
    assert.equal(admin.nome, 'Administrador');
    assert.equal(admin.usuarios, 1, 'o administrador da empresa já vinculado');
    const lista = (await chamar('GET', '/usuarios', tokA)).corpo;
    assert.equal(lista.length, 1);
    assert.equal(lista[0].voce, true);

    const novoPerfil = await chamar('POST', '/usuarios/perfis', tokA, { nome: 'Estoquista', permissoes: ['cad.estoque', 'rel.estoque'] });
    assert.equal(novoPerfil.status, 201, JSON.stringify(novoPerfil.corpo));
    const vendedor = (await chamar('POST', '/usuarios/perfis', tokA, { nome: 'Vendedor Júnior', permissoes: ['vendas.vendas', 'cad.clientes'] })).corpo;
    assert.equal((await chamar('POST', '/usuarios/perfis', tokA, { nome: 'estoquista', permissoes: [] })).status, 409, 'nome repetido');
    assert.equal((await chamar('GET', '/usuarios/perfis', tokA)).corpo.length, 3, 'os perfis padrão não voltam');
    assert.equal((await chamar('PUT', `/usuarios/perfis/${admin.id}`, tokA, { nome: 'X', permissoes: [] })).status, 400, 'Administrador não se edita');

    const base = { nome: 'Vendedor A', usuario: 'vend.a', email: 'vend@a.com', perfilAcessoId: vendedor.id };
    const loginDeOutra = await chamar('POST', '/usuarios', tokA, { ...base, usuario: 'adm.b' });
    assert.equal(loginDeOutra.status, 409);
    assert.ok(loginDeOutra.corpo.campos.usuario, 'login é único no sistema todo');
    const criado = await chamar('POST', '/usuarios', tokA, base);
    assert.equal(criado.status, 201, JSON.stringify(criado.corpo));
    assert.equal(criado.corpo.emailBoasVindas, 'enviado');
    assert.equal(criado.corpo.usuario.perfilNome, 'Vendedor Júnior');
    const senhaVend = senhaDoUltimoEmail();
    const tokVend = (await chamar('POST', '/auth/login', undefined, { usuario: 'vend.a', senha: senhaVend })).corpo.token;
    assert.ok(tokVend, 'o novo usuário entra com a senha do e-mail');
    assert.equal((await chamar('GET', '/usuarios', tokVend)).status, 403, 'só administrador');

    // Plano Básico: até 2 usuários ativos
    const terceiro = await chamar('POST', '/usuarios', tokA, { ...base, usuario: 'outro.a', email: 'outro@a.com' });
    assert.equal(terceiro.status, 409);
    assert.match(terceiro.corpo.erro, /até 2 usuário/);

    const eu = lista[0];
    assert.equal((await chamar('PUT', `/usuarios/${eu.id}`, tokA, { nome: eu.nome, usuario: eu.usuario, email: eu.email, perfilAcessoId: admin.id, ativo: false })).status, 400, 'não se inativa');
    assert.equal(
      (await chamar('PUT', `/usuarios/${eu.id}`, tokA, { nome: eu.nome, usuario: eu.usuario, email: eu.email, perfilAcessoId: vendedor.id, ativo: true })).status,
      400,
      'a empresa não pode ficar sem administrador',
    );
    const redef = await chamar('POST', `/usuarios/${criado.corpo.usuario.id}/redefinir-senha`, tokA);
    assert.equal(redef.status, 200, JSON.stringify(redef.corpo));
    assert.equal(emailsEmConsole.at(-1)!.para, 'vend@a.com');
    assert.equal((await chamar('DELETE', `/usuarios/perfis/${vendedor.id}`, tokA)).status, 409, 'perfil em uso');
    assert.equal((await chamar('DELETE', `/usuarios/${eu.id}`, tokA)).status, 400, 'não se exclui');
    assert.equal((await chamar('DELETE', `/usuarios/${criado.corpo.usuario.id}`, tokA)).status, 204);
    // Outra empresa só enxerga os próprios usuários (RLS)
    const tokDeB = (await chamar('POST', '/auth/login', undefined, { usuario: 'adm.b', senha: senhas.b })).corpo.token;
    const deB = (await chamar('GET', '/usuarios', tokDeB)).corpo as { usuario: string }[];
    assert.deepEqual(deB.map((x) => x.usuario), ['adm.b']);
  });

  await passo('ERP: contas financeiras e formas de pagamento (padrão da empresa nova, vínculos e regras)', async () => {
    type Conta = { id: string; nome: string; tipo: string; sistema: string; padrao: boolean; ativo: boolean; formasPagamento: number; saldoInicial: number; inicio: string };
    type Forma = { id: string; nome: string; meioNfe: string; contaEfetivaNome: string; contaEfetivaId: string; usaContaPadrao: boolean; sistema: boolean };
    const contas = async (tok = tokA) => (await chamar('GET', '/contas-financeiras', tok)).corpo as Conta[];
    const formas = async (tok = tokA) => (await chamar('GET', '/formas-pagamento', tok)).corpo as Forma[];

    // Empresa nova já vem com conta padrão, caixa (gaveta) e cofre; Dinheiro cai no caixa, o resto na padrão
    const iniciais = await contas();
    // Empresa nova: sem conta corrente (pede os dados do banco); o Cofre é a conta padrão
    assert.deepEqual(iniciais.map((c) => c.nome).sort(), ['Caixa Diário', 'Cofre']);
    const caixa = iniciais.find((c) => c.sistema === 'caixa')!;
    const padrao = iniciais.find((c) => c.padrao)!;
    assert.equal(caixa.tipo, 'caixinha');
    assert.equal(iniciais.find((c) => c.sistema === 'cofre')!.tipo, 'cofre', 'empresa nova: Cofre é do tipo cofre');
    assert.equal(padrao.nome, 'Cofre');
    assert.equal(padrao.sistema, 'cofre');
    const fs1 = await formas();
    assert.equal(fs1.length, 21);
    const dinheiro = fs1.find((f) => f.nome === 'Dinheiro')!;
    assert.equal((dinheiro as Forma & { geraQuitado: boolean }).geraQuitado, true, 'empresa nova: Dinheiro já gera quitado');
    assert.ok(fs1.every((f) => (f as Forma & { geraQuitado: boolean }).geraQuitado), 'empresa nova: todas as formas já geram quitado');
    assert.ok(fs1.every((f) => (f as Forma & { autoNfce: boolean }).autoNfce), 'empresa nova: Auto NFC-e ligado em todas as formas');
    // Nas telas de venda só as 4 básicas (as demais formas padrão nascem ocultas)
    assert.deepEqual(
      fs1.filter((f) => !(f as Forma & { ocultarVenda: boolean }).ocultarVenda).map((f) => f.nome),
      ['Dinheiro', 'Pix', 'Cartão de Crédito', 'Cartão de Débito'],
      'empresa nova: só Dinheiro, Pix e cartões nas vendas',
    );
    assert.deepEqual(
      fs1.filter((f) => !(f as Forma & { ocultarCardapio: boolean }).ocultarCardapio).map((f) => f.nome),
      ['Dinheiro', 'Pix', 'Cartão de Crédito', 'Cartão de Débito'],
      'empresa nova: só Dinheiro, Pix e cartões no cardápio digital',
    );
    assert.equal((dinheiro as Forma & { maxParcelas: number }).maxParcelas, 1, 'Dinheiro só à vista');
    // Débito, vales etc. só à vista; crédito parcela (até 12x)
    const parcelasDe = (lista: Forma[], nome: string) => (lista.find((f) => f.nome === nome) as Forma & { maxParcelas: number }).maxParcelas;
    assert.equal(parcelasDe(fs1, 'Cartão de Débito'), 1, 'empresa nova: débito só à vista');
    assert.equal(parcelasDe(fs1, 'Vale Refeição'), 1, 'empresa nova: vale só à vista');
    assert.equal(parcelasDe(fs1, 'Cartão de Crédito'), 12, 'empresa nova: crédito em até 12x');
    const debito = fs1.find((f) => f.nome === 'Cartão de Débito')!;
    const debitoParcelado = await chamar('PUT', `/formas-pagamento/${debito.id}`, tokA, { nome: 'Cartão de Débito', meioNfe: '04', maxParcelas: 6 });
    assert.equal(debitoParcelado.status, 200, JSON.stringify(debitoParcelado.corpo));
    assert.equal(parcelasDe(await formas(), 'Cartão de Débito'), 1, 'débito grava 1 parcela mesmo pedindo 6');
    assert.equal(dinheiro.meioNfe, '01');
    assert.equal(dinheiro.contaEfetivaNome, 'Caixa Diário');
    const pix = fs1.find((f) => f.nome === 'Pix')!;
    assert.equal(pix.meioNfe, '17');
    assert.ok(!pix.usaContaPadrao, 'empresa nova: as formas nascem ligadas ao Cofre (não "conta padrão")');
    assert.equal(pix.contaEfetivaNome, 'Cofre');
    assert.equal((await contas(tokB)).length, 2, 'empresa B tem as próprias (Caixa e Cofre)');

    // Validações por tipo e data
    const semBanco = await chamar('POST', '/contas-financeiras', tokA, { tipo: 'corrente', nome: 'Inter', inicio: '2026-01-01' });
    assert.equal(semBanco.status, 400);
    assert.ok(semBanco.corpo.campos.banco && semBanco.corpo.campos.modalidade);
    const futura = await chamar('POST', '/contas-financeiras', tokA, { tipo: 'caixinha', nome: 'Futura', inicio: '2999-01-01' });
    assert.equal(futura.status, 400);
    assert.ok(futura.corpo.campos.inicio);

    // Conta corrente nova como padrão: a anterior deixa de ser e o Pix passa a cair nela
    const inter = await chamar('POST', '/contas-financeiras', tokA, {
      tipo: 'corrente', nome: 'Banco Inter', banco: 'Banco Inter', agencia: '0001', conta: '12345-6', modalidade: 'PJ', padrao: true, inicio: '2026-01-01', saldoInicial: 1500.5,
    });
    assert.equal(inter.status, 201, JSON.stringify(inter.corpo));
    assert.equal(inter.corpo.saldoInicial, 1500.5);
    assert.equal(inter.corpo.inicio, '2026-01-01');
    const depois = await contas();
    assert.deepEqual(depois.filter((c) => c.padrao).map((c) => c.nome), ['Banco Inter']);
    assert.equal((await formas()).find((f) => f.nome === 'Pix')!.contaEfetivaNome, 'Cofre', 'ligada ao Cofre: não muda com a conta padrão');
    assert.equal((await chamar('POST', '/contas-financeiras', tokA, { tipo: 'caixinha', nome: 'banco inter', inicio: '2026-01-01' })).status, 409, 'nome repetido');
    assert.equal((await contas(tokB)).some((c) => c.nome === 'Banco Inter'), false, 'outra empresa não vê');

    // Contas do caixa e a padrão são protegidas
    assert.equal((await chamar('PUT', `/contas-financeiras/${caixa.id}`, tokA, { tipo: 'caixinha', nome: 'Caixa', inicio: '2026-01-01', ativo: false })).status, 400);
    const renomeia = await chamar('PUT', `/contas-financeiras/${caixa.id}`, tokA, { tipo: 'caixinha', nome: 'Caixa da loja', inicio: '2026-01-01', saldoInicial: 50 });
    assert.equal(renomeia.status, 200, JSON.stringify(renomeia.corpo));
    assert.equal(renomeia.corpo.sistema, 'caixa');
    assert.equal((await chamar('DELETE', `/contas-financeiras/${caixa.id}`, tokA)).status, 400);
    assert.equal((await chamar('DELETE', `/contas-financeiras/${inter.corpo.id}`, tokA)).status, 400, 'padrão não se exclui');

    // Forma nova ligada a uma conta de recebimento; a conta não se exclui enquanto a forma apontar para ela
    const stone = await chamar('POST', '/contas-financeiras', tokA, { tipo: 'recebimento', nome: 'Stone', empresaRecebimento: 'Stone', inicio: '2026-01-01' });
    assert.equal(stone.status, 201, JSON.stringify(stone.corpo));
    const maquininha = await chamar('POST', '/formas-pagamento', tokA, { nome: 'Cartão na maquininha', meioNfe: '03', contaFinanceiraId: stone.corpo.id });
    assert.equal(maquininha.status, 201, JSON.stringify(maquininha.corpo));
    assert.equal(maquininha.corpo.contaEfetivaNome, 'Stone');
    // Regras da forma: gravam; quem não manda (ativar/inativar) mantém; ?pos=1 lista só as da maquininha
    const regras = { prazoDias: 30, maxParcelas: 10, taxaAdministrativa: 3.49, geraQuitado: true, ocultarVenda: false, permitePos: true, ocultarCardapio: true, autoNfce: false };
    const comRegras = await chamar('PUT', `/formas-pagamento/${maquininha.corpo.id}`, tokA, { nome: 'Cartão na maquininha', meioNfe: '03', contaFinanceiraId: stone.corpo.id, ...regras });
    assert.equal(comRegras.status, 200, JSON.stringify(comRegras.corpo));
    assert.deepEqual(
      Object.fromEntries(Object.keys(regras).map((k) => [k, comRegras.corpo[k]])),
      regras,
    );
    const semRegras = await chamar('PUT', `/formas-pagamento/${maquininha.corpo.id}`, tokA, { nome: 'Cartão na maquininha', meioNfe: '03', contaFinanceiraId: stone.corpo.id, ativo: true });
    assert.equal(semRegras.corpo.prazoDias, 30, 'sem as regras no corpo, mantém');
    assert.equal((await chamar('PUT', `/formas-pagamento/${maquininha.corpo.id}`, tokA, { nome: 'Cartão na maquininha', meioNfe: '03', maxParcelas: 0 })).status, 400, 'mínimo 1 parcela');
    assert.deepEqual(
      ((await chamar('GET', '/formas-pagamento?pos=1', tokA)).corpo as { nome: string }[]).map((f) => f.nome),
      ['Cartão na maquininha'],
    );
    assert.equal((await chamar('POST', '/formas-pagamento', tokA, { nome: 'X', meioNfe: '77' })).status, 400, 'meio NF-e inválido');
    assert.equal((await chamar('POST', '/formas-pagamento', tokA, { nome: 'dinheiro', meioNfe: '01' })).status, 409, 'nome repetido');
    const cartao = await chamar('POST', '/contas-financeiras', tokA, {
      tipo: 'cartao', nome: 'Cartão Inter', inicio: '2026-01-01', cartao: { ultimos4: '1234', bandeira: 'Visa', emissor: 'Banco Inter', contaPagamento: inter.corpo.id, fechamento: 5, vencimento: 12 },
    });
    assert.equal(cartao.status, 201, JSON.stringify(cartao.corpo));
    assert.equal(cartao.corpo.cartao.vencimento, '12');
    assert.equal((await chamar('PUT', `/formas-pagamento/${maquininha.corpo.id}`, tokA, { nome: 'Cartão na maquininha', meioNfe: '03', contaFinanceiraId: cartao.corpo.id })).status, 400, 'não cai em cartão de crédito');
    const excluirStone = await chamar('DELETE', `/contas-financeiras/${stone.corpo.id}`, tokA);
    assert.equal(excluirStone.status, 409);
    assert.match(excluirStone.corpo.erro, /Cartão na maquininha/);
    assert.equal((await chamar('DELETE', `/contas-financeiras/${inter.corpo.id}/x`, tokA)).status, 404);
    assert.equal((await chamar('DELETE', `/formas-pagamento/${dinheiro.id}`, tokA)).status, 400, 'forma padrão só inativa');
    assert.equal((await chamar('DELETE', `/formas-pagamento/${maquininha.corpo.id}`, tokA)).status, 204);
    assert.equal((await chamar('DELETE', `/contas-financeiras/${stone.corpo.id}`, tokA)).status, 204);
    // Volta a conta padrão original pelo atalho
    const volta = await chamar('POST', `/contas-financeiras/${padrao.id}/padrao`, tokA);
    assert.equal(volta.status, 200);
    assert.equal((volta.corpo as Conta[]).find((c) => c.padrao)!.nome, 'Cofre');
    assert.equal((await chamar('POST', `/contas-financeiras/${cartao.corpo.id}/padrao`, tokA)).status, 400, 'cartão não é padrão');
    assert.equal((await chamar('GET', '/formas-pagamento/meios-nfe', tokA)).corpo.length, 19);
  });

  await passo('ERP: categorias financeiras (plano padrão da empresa nova, árvore, migração e operações padrão)', async () => {
    type Cat = { id: string; nome: string; tipo: 'receita' | 'despesa'; paiId: string | null; dre: boolean };
    const lista = async (tok = tokA) => (await chamar('GET', '/categorias-financeiras', tok)).corpo as Cat[];
    const cats = await lista();
    assert.equal(cats.filter((c) => c.tipo === 'receita').length, 18, '3 grupos + 13 subcategorias + Sobra de caixa + Receitas de Vendas');
    assert.equal(cats.filter((c) => c.tipo === 'despesa').length, 125, '14 grupos + 110 subcategorias + Quebra de caixa');
    assert.ok(cats.every((c) => c.dre));
    const grupo = (nome: string) => cats.find((c) => c.nome.startsWith(nome) && !c.paiId)!;
    const sub = (nome: string) => cats.find((c) => c.nome === nome && c.paiId)!;
    const adm = grupo('4.05');
    assert.equal(sub('Aluguel').paiId, grupo('4.07').id);
    const padrao = (await chamar('GET', '/categorias-financeiras/padrao', tokA)).corpo as { id: string; categoriaId: string }[];
    assert.equal(padrao.length, 19, '13 operações + quebra e sobra de caixa + OS, contas recebidas, cardápio digital e frente de caixa');
    assert.equal(padrao.find((v) => v.id === 'frente-de-caixa')!.categoriaId, sub('Receitas de Vendas').id);
    assert.equal(padrao.find((v) => v.id === 'ordem-servico')!.categoriaId, sub('Receitas de Serviços').id);
    assert.equal(padrao.find((v) => v.id === 'contas-recebidas')!.categoriaId, sub('Receitas a Identificar').id);
    assert.equal(padrao.find((v) => v.id === 'cardapio-digital')!.categoriaId, sub('Receitas de Vendas').id);
    assert.equal(sub('Receitas de Vendas').paiId, grupo('3.01').id);
    assert.equal(padrao.find((v) => v.id === 'quebra-caixa')!.categoriaId, sub('Quebra de caixa').id);
    assert.equal(padrao.find((v) => v.id === 'juros-pagos')!.categoriaId, sub('Juros pagos').id);
    assert.equal((await lista(tokB)).some((c) => c.id === adm.id), false, 'cada empresa tem o seu plano');

    // Criar: dentro de um grupo; descrição repetida no mesmo nível e pai de outro tipo são recusados
    const nova = await chamar('POST', '/categorias-financeiras', tokA, { tipo: 'despesa', nome: 'Software de gestão', paiId: adm.id });
    assert.equal(nova.status, 201, JSON.stringify(nova.corpo));
    assert.equal(nova.corpo.dre, false);
    assert.equal((await chamar('POST', '/categorias-financeiras', tokA, { tipo: 'despesa', nome: 'software DE gestão', paiId: adm.id })).status, 409);
    assert.equal((await chamar('POST', '/categorias-financeiras', tokA, { tipo: 'receita', nome: 'X', paiId: adm.id })).status, 400, 'pai de outro tipo');
    const neta = await chamar('POST', '/categorias-financeiras', tokA, { tipo: 'despesa', nome: 'ERP', paiId: nova.corpo.id });
    assert.equal(neta.status, 201);
    // Editar: não pode ficar dentro de si mesma; grupo do DRE não renomeia
    assert.equal((await chamar('PUT', `/categorias-financeiras/${nova.corpo.id}`, tokA, { nome: 'Software de gestão', paiId: neta.corpo.id })).status, 400);
    assert.equal((await chamar('PUT', `/categorias-financeiras/${adm.id}`, tokA, { nome: 'Outro nome', paiId: null })).status, 400);
    const renomeia = await chamar('PUT', `/categorias-financeiras/${nova.corpo.id}`, tokA, { nome: 'Sistemas', paiId: adm.id });
    assert.equal(renomeia.corpo.nome, 'Sistemas');
    // Excluir: as de dentro sobem um nível; categoria do DRE e categoria padrão pedem migração
    assert.equal((await chamar('DELETE', `/categorias-financeiras/${nova.corpo.id}`, tokA)).status, 204);
    assert.equal((await lista()).find((c) => c.id === neta.corpo.id)!.paiId, adm.id, 'subiu um nível');
    assert.equal((await chamar('DELETE', `/categorias-financeiras/${sub('Aluguel').id}`, tokA)).status, 409, 'DRE');
    // Migrar "Juros pagos" (padrão de uma operação) para a nova: a operação passa a usar a nova
    assert.equal((await chamar('POST', `/categorias-financeiras/${sub('Juros pagos').id}/migrar`, tokA, { para: adm.id })).status, 400, 'destino no 1º nível');
    assert.equal((await chamar('POST', `/categorias-financeiras/${sub('Juros pagos').id}/migrar`, tokA, { para: neta.corpo.id })).status, 204);
    const depois = (await chamar('GET', '/categorias-financeiras/padrao', tokA)).corpo as { id: string; categoriaId: string }[];
    assert.equal(depois.find((v) => v.id === 'juros-pagos')!.categoriaId, neta.corpo.id);
    assert.equal((await lista()).some((c) => c.nome === 'Juros pagos'), false);
    // Configurar categorias padrão
    const salvo = await chamar('PUT', '/categorias-financeiras/padrao', tokA, [{ operacao: 'tarifas', categoriaId: neta.corpo.id }]);
    assert.equal(salvo.status, 200, JSON.stringify(salvo.corpo));
    assert.equal(salvo.corpo.find((v: { id: string }) => v.id === 'tarifas').categoriaId, neta.corpo.id);
    assert.equal((await chamar('PUT', '/categorias-financeiras/padrao', tokA, [{ operacao: 'tarifas', categoriaId: adm.id }])).status, 400, '1º nível não recebe');
  });

  await passo('ERP: lançamentos (à vista, baixa parcial, parcelado, rateio, período, centro de custo)', async () => {
    type Parc = { numero: number; valor: number; situacao: string; pago: boolean; valorPago?: number; juros?: number; baixas: { id: string; valor: number }[] };
    type Lanc = { id: string; valor: number; categoriaId: string; centroId: string; parcelas: Parc[]; pago: boolean; rateios: { valor: number }[] };
    const cats = (await chamar('GET', '/categorias-financeiras', tokA)).corpo as { id: string; nome: string; tipo: string; paiId: string | null }[];
    const cat = (nome: string) => cats.find((c) => c.nome === nome && c.paiId)!.id;
    const grupo = cats.find((c) => c.tipo === 'despesa' && !c.paiId)!.id;
    const receita = cats.find((c) => c.tipo === 'receita' && c.paiId)!.id;
    const contas = (await chamar('GET', '/contas-financeiras', tokA)).corpo as { id: string; padrao: boolean }[];
    const conta = contas.find((c) => c.padrao)!.id;
    const fornecedor = (await chamar('GET', '/pessoas?papel=fornecedor&situacao=todos', tokA)).corpo.itens[0].id;
    const base = {
      tipo: 'despesa', fornecedorId: fornecedor, competencia: '2026-10-05', descricao: 'Aluguel outubro', valor: 100, categoriaId: cat('Aluguel'),
      contaId: conta, parcelas: [{ numero: 1, vencimento: '2026-10-10', valor: 100 }],
    };

    const novo = await chamar('POST', '/lancamentos', tokA, base);
    assert.equal(novo.status, 201, JSON.stringify(novo.corpo));
    const l = novo.corpo as Lanc;
    assert.equal(l.parcelas[0].situacao, 'aberto');
    // Baixa parcial: a parcela fica "parcial" e o restante em aberto
    const parcial = await chamar('PUT', `/lancamentos/${l.id}`, tokA, { ...base, parcelas: [{ ...base.parcelas[0], baixas: [{ data: '2026-10-10', valor: 40, contaId: conta }] }] });
    assert.equal(parcial.status, 200, JSON.stringify(parcial.corpo));
    assert.equal(parcial.corpo.parcelas[0].situacao, 'parcial');
    assert.equal(parcial.corpo.parcelas[0].pago, false);
    assert.equal(parcial.corpo.parcelas[0].valorPago, 40);
    // Segunda baixa quita, com juros
    const b1 = parcial.corpo.parcelas[0].baixas[0];
    const quitada = await chamar('PUT', `/lancamentos/${l.id}`, tokA, {
      ...base,
      parcelas: [{ ...base.parcelas[0], baixas: [b1, { data: '2026-10-20', valor: 60, juros: 5, contaId: conta }] }],
    });
    assert.equal(quitada.corpo.parcelas[0].situacao, 'pago');
    assert.equal(quitada.corpo.pago, true);
    assert.equal(quitada.corpo.parcelas[0].juros, 5);
    assert.equal(quitada.corpo.parcelas[0].baixas[0].id, b1.id, 'baixa existente mantém o id');
    const demais = await chamar('PUT', `/lancamentos/${l.id}`, tokA, { ...base, parcelas: [{ ...base.parcelas[0], baixas: [{ data: '2026-10-10', valor: 150, contaId: conta }] }] });
    assert.equal(demais.status, 400, 'não paga mais que a parcela');

    // Saldo realizado antes de uma data (baixas de 10/10: -40 e de 20/10: -65 com juros) e período por movimento
    const saldo = async (ate: string) => ((await chamar('GET', `/financeiro/saldos?ate=${ate}`, tokA)).corpo as { contaId: string; saldo: number }[]).find((x) => x.contaId === conta)!.saldo;
    assert.equal(await saldo('2026-10-10'), 0, 'a baixa do próprio dia não entra');
    assert.equal(await saldo('2026-10-11'), -40);
    assert.equal(await saldo('2026-10-21'), -105);
    const porVenc = (await chamar('GET', '/lancamentos?de=2026-10-20&ate=2026-10-20', tokA)).corpo as Lanc[];
    const porMov = (await chamar('GET', '/lancamentos?de=2026-10-20&ate=2026-10-20&campo=movimento', tokA)).corpo as Lanc[];
    assert.equal(porVenc.some((x) => x.id === l.id), false, 'vence em 10/10');
    assert.equal(porMov.some((x) => x.id === l.id), true, 'mas foi pago em 20/10');
    assert.equal(((await chamar('GET', '/lancamentos?de=2026-10-05&ate=2026-10-05&campo=competencia', tokA)).corpo as Lanc[]).some((x) => x.id === l.id), true);
    const uso = (await chamar('GET', '/financeiro/uso', tokA)).corpo as { contas: string[]; categorias: string[] };
    assert.ok(uso.contas.includes(conta) && uso.categorias.includes(cat('Aluguel')), JSON.stringify(uso));
    assert.deepEqual((await chamar('GET', '/financeiro/uso', tokB)).corpo, { contas: [], categorias: [], centros: [] });

    // Validações: soma das parcelas, rateio, categoria (grupo / outro tipo)
    assert.equal((await chamar('POST', '/lancamentos', tokA, { ...base, valor: 300, parcelamento: 3, parcelas: [{ numero: 1, vencimento: '2026-11-10', valor: 100 }] })).status, 400);
    const tres = await chamar('POST', '/lancamentos', tokA, {
      ...base, descricao: 'Equipamento 3x', valor: 300, parcelamento: 3,
      parcelas: ['2026-11-10', '2026-12-10', '2027-01-10'].map((vencimento, i) => ({ numero: i + 1, vencimento, valor: 100 })),
    });
    assert.equal((await chamar('POST', '/lancamentos', tokA, { ...base, parcelas: [{ numero: 1, vencimento: '2026-02-30', valor: 100 }] })).status, 400, 'data que não existe');
    assert.equal(tres.status, 201, JSON.stringify(tres.corpo));
    assert.equal(tres.corpo.parcelas.length, 3);
    assert.equal((await chamar('POST', '/lancamentos', tokA, { ...base, categoriaId: grupo })).status, 400, 'grupo do 1º nível');
    assert.equal((await chamar('POST', '/lancamentos', tokA, { ...base, categoriaId: receita })).status, 400, 'categoria de receita');
    assert.equal((await chamar('POST', '/lancamentos', tokA, { ...base, rateio: true, rateios: [{ categoriaId: cat('Aluguel'), valor: 30 }] })).status, 400, 'rateio incompleto');

    // Centro de custo + rateio; em uso, o centro não pode ser excluído
    const centro = await chamar('POST', '/centros-custo', tokA, { nome: 'Loja 1', codigo: 'L1' });
    assert.equal(centro.status, 201, JSON.stringify(centro.corpo));
    assert.equal((await chamar('POST', '/centros-custo', tokA, { nome: 'loja 1' })).status, 409);
    const rateado = await chamar('POST', '/lancamentos', tokA, {
      ...base, descricao: 'Energia rateada', rateio: true,
      rateios: [{ categoriaId: cat('Energia Elétrica'), centroId: centro.corpo.id, valor: 70 }, { categoriaId: cat('Aluguel'), valor: 30 }],
    });
    assert.equal(rateado.status, 201, JSON.stringify(rateado.corpo));
    assert.equal(rateado.corpo.categoriaId, cat('Energia Elétrica'), 'categoria = 1ª linha do rateio');
    assert.deepEqual(rateado.corpo.rateios.map((r: { valor: number }) => r.valor), [70, 30]);
    assert.equal((await chamar('DELETE', `/centros-custo/${centro.corpo.id}`, tokA)).status, 409, 'centro em uso no rateio');
    const comCentro = (await chamar('GET', `/lancamentos/${rateado.corpo.id}`, tokA)).corpo;
    assert.equal(comCentro.rateios[0].centroId, centro.corpo.id);
    const livre = await chamar('POST', '/centros-custo', tokA, { nome: 'Loja 2', codigo: 'L2' });
    assert.equal((await chamar('DELETE', `/centros-custo/${livre.corpo.id}`, tokA)).status, 204, 'sem uso, exclui');

    // Período (vencimento das parcelas) e id gerado pelo front
    const outubro = (await chamar('GET', '/lancamentos?tipo=despesa&de=2026-10-01&ate=2026-10-31', tokA)).corpo as Lanc[];
    assert.ok(outubro.some((x) => x.id === l.id) && !outubro.some((x) => x.id === tres.corpo.id));
    const janeiro = (await chamar('GET', '/lancamentos?de=2027-01-01&ate=2027-01-31', tokA)).corpo as Lanc[];
    assert.deepEqual(janeiro.map((x) => x.id), [tres.corpo.id]);
    const idFront = '3f2b6c1e-9a7d-4c2e-8b1a-5d6e7f8a9b0c';
    assert.equal((await chamar('POST', '/lancamentos', tokA, { ...base, id: idFront, descricao: 'Da compra', origem: 'compra' })).corpo.id, idFront);

    assert.equal((await chamar('GET', '/lancamentos/existe?tipo=despesa', tokA)).corpo.existe, true);
    assert.equal((await chamar('GET', '/lancamentos/existe?tipo=receita', tokA)).corpo.existe, false);
    // Migrar a categoria leva os lançamentos junto
    const migrar = await chamar('POST', `/categorias-financeiras/${cat('Energia Elétrica')}/migrar`, tokA, { para: cat('Aluguel') });
    assert.equal(migrar.status, 204, JSON.stringify(migrar.corpo));
    const migrado = (await chamar('GET', `/lancamentos/${rateado.corpo.id}`, tokA)).corpo;
    assert.equal(migrado.categoriaId, cat('Aluguel'));
    assert.equal(migrado.rateios[0].categoriaId, cat('Aluguel'));

    // Outra empresa não vê; exclusão em lote
    assert.equal((await chamar('GET', '/lancamentos', tokB)).corpo.length, 0);
    assert.equal((await chamar('GET', `/lancamentos/${l.id}`, tokB)).status, 404);
    const exc = await chamar('DELETE', '/lancamentos', tokA, { ids: [l.id, idFront] });
    assert.equal(exc.corpo.excluidos, 2);
    assert.equal((await chamar('GET', `/lancamentos/${l.id}`, tokA)).status, 404);
  });

  await passo('ERP: frente de caixa (caixas = caixinhas, usuários do caixa, abertura, faturamento à vista, sangria, fechamento)', async () => {
    type Caixa = { contaId: string; nome: string; permitido: boolean; valorGaveta: number; sessao: { id: string } | null };
    type Sessao = {
      id: string;
      aberta: boolean;
      conferido: number | null;
      sistema: number;
      resumo: { gaveta: number; suprimentos: number; sangrias: number; porGrupo: Record<string, number>; total: number; totalAPrazo: number; totalFaturado: number };
      movimentos: { tipo: string; valor: number; vencimento: string | null }[];
    };
    const caixas = async (tok = tokA) => (await chamar('GET', '/caixa', tok)).corpo as Caixa[];
    const iniciais = await caixas();
    assert.equal(iniciais.length, 1, 'toda empresa começa com um caixa (a conta de sistema)');
    const nomeCaixa = iniciais[0].nome;
    assert.equal(iniciais[0].sessao, null);
    const gavetaId = iniciais[0].contaId;

    // Operador comum: opera o caixa sem usuários vinculados, não o caixa vinculado só ao administrador
    const perfil = (await chamar('POST', '/usuarios/perfis', tokA, { nome: 'Operador de caixa', permissoes: ['vendas.vendas'] })).corpo;
    const criado = await chamar('POST', '/usuarios', tokA, { nome: 'Operador', usuario: 'op.a', email: 'op@a.com', perfilAcessoId: perfil.id });
    assert.equal(criado.status, 201, JSON.stringify(criado.corpo));
    const tokOp = (await chamar('POST', '/auth/login', undefined, { usuario: 'op.a', senha: senhaDoUltimoEmail() })).corpo.token;
    const eu = ((await chamar('GET', '/usuarios', tokA)).corpo as { id: string; voce: boolean }[]).find((u) => u.voce)!;
    const pdv2 = await chamar('POST', '/contas-financeiras', tokA, { tipo: 'caixinha', nome: 'PDV 2', inicio: '2026-01-01', frenteCaixa: true, usuariosCaixa: [eu.id] });
    assert.equal(pdv2.status, 201, JSON.stringify(pdv2.corpo));
    assert.deepEqual(pdv2.corpo.usuariosCaixa, [eu.id]);
    const doOp = await caixas(tokOp);
    assert.deepEqual(
      doOp.map((c) => [c.nome, c.permitido]),
      [
        [nomeCaixa, true],
        ['PDV 2', false],
      ],
    );
    assert.equal((await chamar('POST', '/caixa/abrir', tokOp, { contaId: pdv2.corpo.id, valor: 0 })).status, 403, 'não vinculado ao caixa');
    // Conta que não é caixinha não vira caixa
    const corrente = await chamar('POST', '/contas-financeiras', tokA, { tipo: 'corrente', nome: 'Banco X', banco: '001', agencia: '1', conta: '2', modalidade: 'PJ', inicio: '2026-01-01', frenteCaixa: true });
    assert.equal(corrente.status, 201, JSON.stringify(corrente.corpo));
    assert.equal(corrente.corpo.frenteCaixa, false);

    // Saldos das contas (realizado até amanhã) para conferir as transferências do caixa
    const amanha = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
    const saldos = async () => Object.fromEntries(((await chamar('GET', `/financeiro/saldos?ate=${amanha}`, tokA)).corpo as { contaId: string; saldo: number }[]).map((x) => [x.contaId, x.saldo]));
    const cofreId = ((await chamar('GET', '/contas-financeiras', tokA)).corpo as { id: string; sistema: string }[]).find((c) => c.sistema === 'cofre')!.id;
    // A empresa cadastrou o banco e ligou o Pix a ele: o Pix recebido no caixa cai no banco, não no Cofre
    const bancoPadrao = await chamar('POST', '/contas-financeiras', tokA, { tipo: 'corrente', nome: 'Banco do caixa', banco: 'Itaú', agencia: '1', conta: '2', modalidade: 'PJ', inicio: '2026-01-01' });
    assert.equal(bancoPadrao.status, 201, JSON.stringify(bancoPadrao.corpo));
    const formaPix = ((await chamar('GET', '/formas-pagamento', tokA)).corpo as { id: string; nome: string; meioNfe: string }[]).find((f) => f.nome === 'Pix')!;
    assert.equal((await chamar('PUT', `/formas-pagamento/${formaPix.id}`, tokA, { nome: 'Pix', meioNfe: formaPix.meioNfe, contaFinanceiraId: bancoPadrao.corpo.id })).status, 200);
    const antes = await saldos();

    // Abre com R$ 100 (último fechamento 0): suprimento automático; não abre duas vezes
    const aberta = await chamar('POST', '/caixa/abrir', tokOp, { contaId: gavetaId, valor: 100 });
    assert.equal(aberta.status, 201, JSON.stringify(aberta.corpo));
    const sessaoId = (aberta.corpo as Sessao).id;
    assert.equal((aberta.corpo as Sessao).resumo.suprimentos, 100);
    assert.equal((aberta.corpo as Sessao).resumo.gaveta, 100);
    assert.equal((aberta.corpo as Sessao).resumo.total, 100, 'total do caixa = saldo inicial + suprimento');
    assert.equal((aberta.corpo as Sessao & { valorAbertura: number }).valorAbertura, 100, 'valor contado na abertura');
    assert.equal((await chamar('POST', '/caixa/abrir', tokA, { contaId: gavetaId, valor: 100 })).status, 409);
    const inativar = await chamar('PUT', `/contas-financeiras/${gavetaId}`, tokA, { tipo: 'caixinha', nome: nomeCaixa, inicio: '2026-01-01', ativo: false });
    assert.equal(inativar.status, 400, 'caixa aberto não inativa');

    // Recebimento da OS: à vista em dinheiro cai na gaveta; Pix na conta da forma; parcelado só gera a conta a receber
    const fs = (await chamar('GET', '/formas-pagamento', tokA)).corpo as { id: string; nome: string; meioNfe: string }[];
    const formaDe = (meio: string) => fs.find((f) => f.meioNfe === meio)!.id;
    const cats = (await chamar('GET', '/categorias-financeiras', tokA)).corpo as { id: string; tipo: string; paiId: string | null }[];
    const receita = cats.find((c) => c.tipo === 'receita' && c.paiId)!.id;
    const catDespesa = cats.find((c) => c.tipo === 'despesa' && c.paiId)!.id;
    type Lanc = { id: string; valor: number; parcelas: { numero: number; valor: number; situacao: string; baixas: { contaId: string }[] }[] };
    const lancamento = async (id: string) => (await chamar('GET', `/lancamentos/${id}`, tokA)).corpo as Lanc;
    const pg = (meio: string, valor: number, aVista = true, parcelas = [{ vencimento: '2026-10-18', valor }]) => ({ forma: formaDe(meio), aVista, parcelas });
    const receber = (descricao: string, pagamentos: unknown[], lancamentoId?: string, tok = tokOp, id = sessaoId) =>
      chamar('POST', `/caixa/sessoes/${id}/receber`, tok, {
        lancamentoId,
        cabecalho: { descricao, categoriaId: receita, competencia: '2026-10-18' },
        pagamentos,
        origem: 'ordem_servico',
        origemId: descricao,
      });
    const r1 = await receber('Ordem de serviço 1', [pg('01', 50)]);
    assert.equal(r1.status, 201, JSON.stringify(r1.corpo));
    const l1 = await lancamento(r1.corpo.lancamentoId);
    assert.equal(l1.parcelas[0].situacao, 'pago');
    assert.equal(l1.parcelas[0].baixas[0].contaId, gavetaId, 'dinheiro na gaveta do caixa');
    const r2 = await receber('Ordem de serviço 2', [pg('17', 30)]);
    assert.notEqual((await lancamento(r2.corpo.lancamentoId)).parcelas[0].baixas[0].contaId, gavetaId);
    const r3 = await receber('Ordem de serviço 3', [
      pg('15', 200, false, [
        { vencimento: '2026-11-18', valor: 100 },
        { vencimento: '2026-12-18', valor: 100 },
      ]),
    ]);
    assert.equal(r3.status, 201, JSON.stringify(r3.corpo));
    assert.deepEqual(
      (await lancamento(r3.corpo.lancamentoId)).parcelas.map((p) => p.situacao),
      ['aberto', 'aberto'],
    );
    let s = (await chamar('GET', `/caixa/sessoes/${sessaoId}`, tokA)).corpo as Sessao;
    assert.equal(s.resumo.gaveta, 150);
    assert.equal(s.resumo.porGrupo.pix, 30);
    assert.equal(s.movimentos.filter((m) => m.tipo === 'recebimento').length, 2, 'parcelado não entra no caixa');
    // ...mas fica registrado como faturado a prazo, fora do saldo
    assert.deepEqual(
      s.movimentos.filter((m) => m.tipo === 'a_prazo').map((m) => [m.valor, String(m.vencimento).slice(0, 10)]),
      [
        [100, '2026-11-18'],
        [100, '2026-12-18'],
      ],
    );
    assert.equal(s.resumo.totalAPrazo, 200);
    assert.equal(s.resumo.totalFaturado, 280, 'faturado = 50 dinheiro + 30 Pix + 200 a prazo');
    assert.equal(s.resumo.total, 180, 'a prazo não entra no total do caixa');

    // OS de R$ 100 com entradas: R$ 20 em dinheiro, depois R$ 30 no Pix; no faturamento, R$ 50 no boleto
    const e1 = await receber('Ordem de serviço 5', [pg('01', 20)]);
    const l5 = e1.corpo.lancamentoId as string;
    assert.equal((await receber('Ordem de serviço 5', [pg('17', 30)], l5)).status, 201);
    assert.equal((await receber('Ordem de serviço 5', [pg('15', 50, false, [{ vencimento: '2026-11-18', valor: 50 }])], l5)).status, 201);
    let lanc5 = await lancamento(l5);
    assert.equal(lanc5.valor, 100);
    assert.deepEqual(
      lanc5.parcelas.map((p) => p.situacao),
      ['pago', 'pago', 'aberto'],
    );
    s = (await chamar('GET', `/caixa/sessoes/${sessaoId}`, tokA)).corpo as Sessao;
    assert.equal(s.resumo.gaveta, 170, '150 + 20 em dinheiro');
    assert.equal(s.resumo.porGrupo.pix, 60, '30 + 30 no Pix');
    assert.equal(s.resumo.total, 230, 'total do caixa: gaveta 170 + Pix 60 (todas as formas)');
    type Recs = { pagos: { numero: number; valor: number; caixa: { aberto: boolean } | null; devolvido: unknown }[]; aberto: number };
    const recs = async (id: string) => (await chamar('GET', `/caixa/recebimentos/${id}`, tokA)).corpo as Recs;
    assert.deepEqual((await recs(l5)).pagos.map((p) => [p.numero, p.valor, p.caixa?.aberto]), [
      [1, 20, true],
      [2, 30, true],
    ]);
    assert.equal((await recs(l5)).aberto, 50);

    // Desfaturar: sai só o que está em aberto (o boleto); as entradas pagas continuam
    const desf = await chamar('POST', `/caixa/desfaturar/${l5}`, tokA);
    assert.equal(desf.status, 200, JSON.stringify(desf.corpo));
    lanc5 = await lancamento(l5);
    assert.equal(lanc5.valor, 50);
    assert.equal(lanc5.parcelas.length, 2);
    s = (await chamar('GET', `/caixa/sessoes/${sessaoId}`, tokA)).corpo as Sessao;
    assert.equal(s.resumo.totalAPrazo, 200, 'o boleto desfaturado sai do "a prazo" do caixa');
    // Estorno com o caixa do pagamento aberto: o Pix sai do caixa e da conta a receber
    const est = await chamar('POST', '/caixa/estornar', tokOp, { lancamentoId: l5, numero: 2 });
    assert.equal(est.status, 200, JSON.stringify(est.corpo));
    assert.equal(est.corpo.modo, 'removido');
    assert.equal((await lancamento(l5)).valor, 20);
    s = (await chamar('GET', `/caixa/sessoes/${sessaoId}`, tokA)).corpo as Sessao;
    assert.equal(s.resumo.porGrupo.pix, 30);

    // Sangria além da gaveta é recusada; estornar o único pagamento (caixa aberto) exclui a conta a receber
    assert.equal((await chamar('POST', `/caixa/sessoes/${sessaoId}/sangria`, tokOp, { valor: 500 })).status, 400);
    assert.equal((await chamar('POST', `/caixa/sessoes/${sessaoId}/sangria`, tokOp, { valor: 50, observacao: 'Depósito' })).status, 200);
    const est1 = await chamar('POST', '/caixa/estornar', tokOp, { lancamentoId: r1.corpo.lancamentoId, numero: 1 });
    assert.equal(est1.corpo.lancamentoId, null, 'sem pagamentos, a conta a receber sai');
    assert.equal((await chamar('GET', `/lancamentos/${r1.corpo.lancamentoId}`, tokA)).status, 404);
    s = (await chamar('GET', `/caixa/sessoes/${sessaoId}`, tokA)).corpo as Sessao;
    assert.equal(s.resumo.gaveta, 70, '100 + 50 + 20 − 50 de sangria − estorno de 50');
    // Suprimento e sangria viram transferências cofre ⇄ gaveta (extrato e saldo das contas; fora da DRE)
    const transf = (await chamar('GET', '/financeiro/transferencias', tokA)).corpo as { contaOrigemId: string; contaDestinoId: string; valor: number; descricao: string }[];
    assert.deepEqual(
      transf.map((t) => [t.descricao, t.valor, t.contaOrigemId === cofreId ? 'cofre→gaveta' : t.contaDestinoId === cofreId ? 'gaveta→cofre' : '?']),
      [
        ['Suprimento de caixa', 100, 'cofre→gaveta'],
        ['Sangria de caixa', 50, 'gaveta→cofre'],
      ],
    );
    const depois = await saldos();
    assert.equal(Math.round((depois[cofreId] - antes[cofreId]) * 100) / 100, -50, 'cofre: −100 do suprimento + 50 da sangria');
    assert.equal(Math.round((depois[gavetaId] - antes[gavetaId]) * 100) / 100, 70, 'gaveta: +100 − 50 + 20 (OS 5)');
    assert.equal((await chamar('GET', '/financeiro/transferencias', tokB)).corpo.length, 0, 'outra empresa não vê');

    // Venda do PDV com a forma cadastrada: o grupo sai do meio da NF-e (03 = crédito) e o movimento guarda a forma
    const credito = formaDe('03');
    const antesCredito = s.resumo.porGrupo.credito ?? 0;
    const vPdv = await chamar('POST', `/caixa/sessoes/${sessaoId}/vendas`, tokOp, { descricao: 'Venda 1', formaPagamentoId: credito, valor: 40, origemId: 'venda-pdv-1' });
    assert.equal(vPdv.status, 201, JSON.stringify(vPdv.corpo));
    s = (await chamar('GET', `/caixa/sessoes/${sessaoId}`, tokA)).corpo as Sessao;
    assert.equal(s.resumo.porGrupo.credito, antesCredito + 40, 'crédito pelo meio da forma');
    assert.equal(s.resumo.gaveta, 70, 'cartão não entra na gaveta');
    const formaB = ((await chamar('GET', '/formas-pagamento', tokB)).corpo as { id: string }[])[0].id;
    assert.equal((await chamar('POST', `/caixa/sessoes/${sessaoId}/vendas`, tokOp, { descricao: 'Venda 2', formaPagamentoId: formaB, valor: 10, origemId: 'x' })).status, 400, 'forma de outra empresa');
    assert.equal((await chamar('POST', `/caixa/sessoes/${sessaoId}/vendas`, tokOp, { descricao: 'Venda 3', valor: 10, origemId: 'x' })).status, 400, 'sem forma nem grupo');

    // Venda completa do PDV (função do banco, atômica): estoque, número, conta a receber (origem pdv, categoria
    // "Frente de caixa") e recebimentos no caixa, numa transação só
    const novoProduto = async (corpo: Record<string, unknown>) => {
      const r = await chamar('POST', '/produtos', tokA, { unidade: 'Unidade (UN)', ...corpo });
      assert.equal(r.status, 201, JSON.stringify(r.corpo));
      return r.corpo.id as string;
    };
    const refri = await novoProduto({ nome: 'REFRI PDV', valor: 10 });
    const queijo = await novoProduto({ nome: 'QUEIJO PDV', formato: 'materia-prima' });
    // Pizza não controla estoque: a ficha rende 2 e usa 0,5 de queijo (cada pizza vendida baixa 0,25)
    const pizza = await novoProduto({ nome: 'PIZZA PDV', valor: 8, controlaEstoque: false, fichaTecnica: { rendimento: 2, nos: [{ id: 'q', tipo: 'insumo', produtoId: queijo, quantidade: 0.5 }] } });
    // Combo: 2 refris por kit (o kit não tem estoque próprio: saem os componentes)
    const comboPdv = await novoProduto({ nome: 'COMBO PDV', formato: 'kit', valor: 15, kit: [{ produtoId: refri, quantidade: 2, valorUnitario: 7.5 }] });
    const entrada = await chamar('POST', '/estoque/movimentacoes', tokA, {
      data: '2026-11-01',
      descricao: 'Estoque do PDV',
      itens: [
        { produtoId: refri, tipo: 'entrada', quantidade: 20 },
        { produtoId: queijo, tipo: 'entrada', quantidade: 5 },
      ],
    });
    assert.equal(entrada.status, 201, JSON.stringify(entrada.corpo));
    const saldoDe = async (id: string) => ((await chamar('GET', `/produtos?ids=${id}`, tokA)).corpo as { estoque: number }[])[0].estoque;

    // 1 refri + 2 pizzas + 1 combo = R$ 41: R$ 11 em dinheiro (troco de R$ 10: entra R$ 1) + R$ 40 no crédito em 3x
    const dinheiroId = formaDe('01');
    const pixId = formaDe('17');
    const vendaPdv = {
      id: crypto.randomUUID(),
      itens: [
        { produtoId: refri, nome: 'REFRI PDV', quantidade: 1, valor: 10 },
        { produtoId: pizza, nome: 'PIZZA PDV', quantidade: 2, valor: 8 },
        { produtoId: comboPdv, nome: 'COMBO PDV', quantidade: 1, valor: 15 },
      ],
      total: 41,
      pagamentos: [
        { formaPagamentoId: dinheiroId, nome: 'Dinheiro', valor: 11 },
        { formaPagamentoId: credito, nome: 'Cartão de Crédito', valor: 40, parcelas: 3 },
      ],
      troco: 10,
      cliente: 'CONSUMIDOR NÃO INFORMADO',
    };
    const urlVenda = `/caixa/sessoes/${sessaoId}/vendas-pdv`;
    const antesVenda = s.resumo;
    assert.equal((await chamar('POST', urlVenda, tokOp, { ...vendaPdv, total: 50 })).status, 400, 'total não confere com os itens');
    assert.equal((await chamar('POST', urlVenda, tokOp, { ...vendaPdv, troco: 0 })).status, 400, 'pago passa do total');
    assert.equal((await chamar('POST', urlVenda, tokOp, { ...vendaPdv, pagamentos: [{ formaPagamentoId: credito, valor: 51 }] })).status, 400, 'troco só do dinheiro');
    const formaDeB = ((await chamar('GET', '/formas-pagamento', tokB)).corpo as { id: string }[])[0].id;
    const comFormaDeB = await chamar('POST', urlVenda, tokOp, { ...vendaPdv, id: crypto.randomUUID(), pagamentos: [{ formaPagamentoId: formaDeB, valor: 41 }], troco: 0 });
    assert.equal(comFormaDeB.status, 400, 'forma de outra empresa: o RLS vale na chamada direta (uma ida ao banco)');
    const semProduto = await chamar('POST', urlVenda, tokOp, { ...vendaPdv, id: crypto.randomUUID(), itens: [{ produtoId: crypto.randomUUID(), nome: 'X', quantidade: 1, valor: 41 }] });
    assert.equal(semProduto.status, 409, 'produto que não existe');
    assert.equal(await saldoDe(refri), 20, 'venda recusada não mexe no estoque');

    const gravada = await chamar('POST', urlVenda, tokOp, vendaPdv);
    assert.equal(gravada.status, 201, JSON.stringify(gravada.corpo));
    assert.equal(gravada.corpo.numero, 1);
    assert.equal(gravada.corpo.repetida, false);
    // Estoque na mesma transação: refri 1 + 2 do combo; queijo 2 pizzas × 0,25; a resposta já traz os saldos
    assert.equal(await saldoDe(refri), 17);
    assert.equal(await saldoDe(queijo), 4.5);
    assert.deepEqual(
      (gravada.corpo.saldos as { id: string; estoque: number }[]).map((x) => [x.id, x.estoque]).sort(),
      [
        [refri, 17],
        [queijo, 4.5],
      ].sort(),
    );
    // Repetir a mesma venda (rede caiu antes da resposta): devolve a gravada, sem duplicar nem baixar de novo
    const repetida = await chamar('POST', urlVenda, tokOp, vendaPdv);
    assert.equal(repetida.status, 200);
    assert.equal(repetida.corpo.repetida, true);
    assert.equal(repetida.corpo.numero, 1);
    assert.equal(await saldoDe(refri), 17, 'repetição não baixa o estoque de novo');

    const receitaPdv = await lancamento(gravada.corpo.receitaId);
    assert.equal(receitaPdv.valor, 41, 'a conta a receber fica com o total (o troco sai do dinheiro)');
    assert.deepEqual(
      receitaPdv.parcelas.map((p) => [p.valor, p.situacao]),
      [
        [1, 'pago'],
        [13.34, 'pago'],
        [13.33, 'pago'],
        [13.33, 'pago'],
      ],
    );
    s = (await chamar('GET', `/caixa/sessoes/${sessaoId}`, tokA)).corpo as Sessao;
    assert.equal(s.resumo.gaveta, antesVenda.gaveta + 1, 'na gaveta só o que fica do dinheiro');
    assert.equal(s.resumo.porGrupo.credito, antesVenda.porGrupo.credito + 40);
    const listaPdv = await chamar('GET', '/caixa/vendas-pdv?limite=10', tokOp);
    assert.equal(listaPdv.corpo.total, 1);
    assert.deepEqual((listaPdv.corpo.itens as { numero: number; total: number; pagamentos: unknown[] }[]).map((v) => [v.numero, v.total, v.pagamentos.length]), [[1, 41, 2]]);
    assert.equal((await chamar('GET', `/caixa/vendas-pdv/${vendaPdv.id}`, tokOp)).corpo.numero, 1);
    assert.equal((await chamar('GET', '/caixa/vendas-pdv', tokB)).corpo.total, 0, 'outra empresa não vê');

    // Simultâneas: 8 vendas do mesmo produto ao mesmo tempo + a mesma venda enviada 2 vezes ao mesmo tempo
    const vendaRefri = () => ({ id: crypto.randomUUID(), itens: [{ produtoId: refri, nome: 'REFRI PDV', quantidade: 1, valor: 10 }], total: 10, pagamentos: [{ formaPagamentoId: pixId, nome: 'Pix', valor: 10 }] });
    const lote = Array.from({ length: 8 }, vendaRefri);
    const dupla = vendaRefri();
    const respostas = await Promise.all([...lote, dupla, dupla].map((v) => chamar('POST', urlVenda, tokOp, v)));
    assert.ok(respostas.every((r) => r.status === 201 || r.status === 200), JSON.stringify(respostas.map((r) => r.status)));
    assert.deepEqual(respostas.slice(-2).map((r) => r.status).sort(), [200, 201], 'a mesma venda 2 vezes: grava uma, a outra recebe a gravada');
    const numeros = new Set(respostas.map((r) => r.corpo.numero as number));
    assert.equal(numeros.size, 9, 'números únicos, sem repetir');
    assert.equal(await saldoDe(refri), 17 - 9, 'cada venda baixou uma vez (nenhuma baixa perdida)');

    // Etiqueta de balança com o preço na barra: quantidade e preço unitário com 3 casas, para o total do item bater com
    // a etiqueta (2,661 kg × R$ 49,895 = R$ 132,77). Produto sem controle de estoque: não mexe nos saldos conferidos aqui
    const alcatra = (await chamar('POST', '/produtos', tokA, { nome: 'ALCATRA BALANCA', valor: 49.9, controlaEstoque: false })).corpo as { id: string };
    const vendaBalanca = { id: crypto.randomUUID(), itens: [{ produtoId: alcatra.id, nome: 'ALCATRA BALANCA', quantidade: 2.661, valor: 49.894775 }], total: 132.77, pagamentos: [{ formaPagamentoId: pixId, nome: 'Pix', valor: 132.77 }] };
    const vb = await chamar('POST', urlVenda, tokOp, vendaBalanca);
    assert.equal(vb.status, 201, JSON.stringify(vb.corpo));
    const itemBalanca = (vb.corpo.itens as { quantidade: number; valor: number }[])[0];
    assert.deepEqual([itemBalanca.quantidade, itemBalanca.valor, vb.corpo.total], [2.661, 49.895, 132.77], 'preço unitário com 3 casas');
    assert.equal((await chamar('DELETE', `/caixa/vendas-pdv/${vendaBalanca.id}`, tokOp)).status, 200);

    // Alterar a venda (Editar em Últimos pedidos, 0090): mesmo id e número; o estoque recebe só a diferença do consumo
    // e a conta a receber continua a mesma, com as parcelas e os recebimentos do caixa refeitos na data da venda
    const urlAlterar = `/caixa/vendas-pdv/${vendaPdv.id}`;
    const antesAlterar = ((await chamar('GET', `/caixa/sessoes/${sessaoId}`, tokA)).corpo as Sessao).resumo;
    // Sai a pizza (o queijo volta) e o refri avulso vai a 3 (+2 refris): R$ 45 no Pix
    const alteracao = {
      ...vendaPdv,
      itens: [
        { produtoId: refri, nome: 'REFRI PDV', quantidade: 3, valor: 10 },
        { produtoId: comboPdv, nome: 'COMBO PDV', quantidade: 1, valor: 15 },
      ],
      total: 45,
      pagamentos: [{ formaPagamentoId: pixId, nome: 'Pix', valor: 45 }],
      troco: 0,
      observacao: 'Trocou as pizzas por refris',
      responsavel: 'OUTRO OPERADOR',
    };
    assert.equal((await chamar('PUT', urlAlterar, tokOp, { ...alteracao, total: 50 })).status, 400, 'total que não confere');
    assert.equal((await chamar('PUT', urlAlterar, tokB, alteracao)).status, 404, 'outra empresa não altera');
    assert.equal((await chamar('PUT', `/caixa/vendas-pdv/${crypto.randomUUID()}`, tokOp, alteracao)).status, 404);
    assert.equal(await saldoDe(refri), 8, 'alteração recusada não mexe no estoque');
    const alterada = await chamar('PUT', urlAlterar, tokOp, alteracao);
    assert.equal(alterada.status, 200, JSON.stringify(alterada.corpo));
    assert.equal(alterada.corpo.numero, 1, 'mesmo número');
    assert.equal(alterada.corpo.id, vendaPdv.id);
    assert.equal(alterada.corpo.total, 45);
    assert.equal(alterada.corpo.receitaId, gravada.corpo.receitaId, 'a mesma conta a receber');
    assert.equal(alterada.corpo.observacao, 'Trocou as pizzas por refris');
    assert.equal(alterada.corpo.responsavel, '', 'o responsável continua o da venda');
    assert.equal(alterada.corpo.data, gravada.corpo.data, 'a data continua a da venda');
    assert.equal(await saldoDe(refri), 6, 'refri: consumia 3 (1 + 2 do combo), passa a 5: baixa só mais 2');
    assert.equal(await saldoDe(queijo), 5, 'a pizza saiu: o queijo dela volta');
    assert.deepEqual(
      (alterada.corpo.saldos as { id: string; estoque: number }[]).map((x) => [x.id, x.estoque]).sort(),
      [
        [refri, 6],
        [queijo, 5],
      ].sort(),
    );
    const receitaAlterada = await lancamento(gravada.corpo.receitaId);
    assert.equal(receitaAlterada.valor, 45);
    assert.deepEqual(receitaAlterada.parcelas.map((p) => [p.valor, p.situacao]), [[45, 'pago']], 'parcelas refeitas: só o Pix');
    s = (await chamar('GET', `/caixa/sessoes/${sessaoId}`, tokA)).corpo as Sessao;
    assert.equal(s.resumo.gaveta, antesAlterar.gaveta - 1, 'sai o R$ 1 que ficou do dinheiro');
    assert.equal(s.resumo.porGrupo.credito, antesAlterar.porGrupo.credito - 40, 'sai o crédito');
    assert.equal(s.resumo.porGrupo.pix, antesAlterar.porGrupo.pix + 45, 'entra o Pix');
    const movsVenda = (s.movimentos as unknown as { descricao: string; data: string; valor: number }[]).filter((m) => m.descricao === 'Venda PDV nº 000001');
    assert.deepEqual(movsVenda.map((m) => m.valor), [45]);
    assert.equal(new Date(movsVenda[0].data).getTime(), new Date(gravada.corpo.data).getTime(), 'o recebimento fica na hora da venda');
    // Repetir a mesma alteração (rede caiu antes da resposta) chega ao mesmo resultado
    const repetirAlteracao = await chamar('PUT', urlAlterar, tokOp, alteracao);
    assert.equal(repetirAlteracao.status, 200);
    assert.equal(await saldoDe(refri), 6, 'repetir não baixa de novo');
    assert.equal((await lancamento(gravada.corpo.receitaId)).parcelas.length, 1);
    s = (await chamar('GET', `/caixa/sessoes/${sessaoId}`, tokA)).corpo as Sessao;
    assert.equal(s.resumo.porGrupo.pix, antesAlterar.porGrupo.pix + 45, 'nem duplica o recebimento');

    // Excluir (caixa aberto): devolve ao estoque exatamente o que saiu, tira os recebimentos e a conta a receber
    for (const v of [...lote, dupla]) assert.equal((await chamar('DELETE', `/caixa/vendas-pdv/${v.id}`, tokOp)).status, 200);
    const excluida = await chamar('DELETE', `/caixa/vendas-pdv/${vendaPdv.id}`, tokOp);
    assert.equal(excluida.status, 200, JSON.stringify(excluida.corpo));
    assert.equal(await saldoDe(refri), 20, 'a exclusão devolve o consumo da venda alterada');
    assert.equal(await saldoDe(queijo), 5);
    assert.equal((await chamar('GET', `/lancamentos/${gravada.corpo.receitaId}`, tokA)).status, 404);
    assert.equal((await chamar('DELETE', `/caixa/vendas-pdv/${vendaPdv.id}`, tokOp)).status, 404);
    s = (await chamar('GET', `/caixa/sessoes/${sessaoId}`, tokA)).corpo as Sessao;
    assert.equal(s.resumo.gaveta, antesVenda.gaveta);
    assert.equal(s.resumo.porGrupo.credito, antesVenda.porGrupo.credito);
    assert.equal(s.resumo.porGrupo.pix, antesVenda.porGrupo.pix);
    assert.equal((await chamar('GET', '/caixa/vendas-pdv', tokOp)).corpo.total, 0);

    // Comprovante da venda por e-mail: valida o endereço e monta o resumo com a empresa
    const comprovante = {
      numero: 1,
      data: '19/11/2026 14:57',
      cliente: 'CONSUMIDOR <NÃO> INFORMADO',
      itens: [{ nome: 'COCA LATA', quantidade: 2, valor: 6.5 }],
      subtotal: 13,
      desconto: 3,
      total: 10,
      pagamentos: [{ nome: 'Dinheiro', valor: 20 }],
      troco: 10,
    };
    assert.equal((await chamar('POST', '/caixa/vendas/email', tokOp, { para: 'nao-e-email', venda: comprovante })).status, 400);
    const envio = await chamar('POST', '/caixa/vendas/email', tokOp, { para: 'Cliente@Teste.com', venda: comprovante });
    assert.equal(envio.status, 200, JSON.stringify(envio.corpo));
    const emailVenda = emailsEmConsole.at(-1)!;
    assert.equal(emailVenda.para, 'cliente@teste.com');
    assert.match(emailVenda.assunto, /Comprovante da venda nº 1/);
    assert.ok(emailVenda.html.includes('COCA LATA') && emailVenda.html.includes('Troco') && emailVenda.html.includes('&lt;NÃO&gt;'), 'itens, troco e texto escapado');

    // Fecha com R$ 65 contados; caixa fechado não recebe; reabre com o valor do fechamento sem ajuste
    const fechada = await chamar('POST', `/caixa/sessoes/${sessaoId}/fechar`, tokOp, { conferido: 65 });
    assert.equal(fechada.status, 200, JSON.stringify(fechada.corpo));
    assert.equal((fechada.corpo as Sessao).sistema, 70);
    assert.equal((fechada.corpo as Sessao).conferido, 65);
    assert.equal((await receber('OS 4', [pg('01', 10)])).status, 409);
    const vendaFechado = await chamar('POST', `/caixa/sessoes/${sessaoId}/vendas-pdv`, tokOp, {
      id: crypto.randomUUID(),
      itens: [{ produtoId: refri, nome: 'REFRI PDV', quantidade: 1, valor: 10 }],
      total: 10,
      pagamentos: [{ formaPagamentoId: formaDe('17'), valor: 10 }],
    });
    assert.equal(vendaFechado.status, 409, 'caixa fechado não vende');
    assert.equal(await saldoDe(refri), 20, 'nem baixa estoque');
    assert.equal((await caixas())[0].valorGaveta, 65);
    // Reabrir: só administrador; volta aberta sem o fechamento; fecha de novo para seguir
    assert.equal((await chamar('POST', `/caixa/sessoes/${sessaoId}/reabrir`, tokOp)).status, 403, 'operador não reabre');
    const reab = await chamar('POST', `/caixa/sessoes/${sessaoId}/reabrir`, tokA);
    assert.equal(reab.status, 200, JSON.stringify(reab.corpo));
    assert.equal((reab.corpo as Sessao).aberta, true);
    assert.equal((reab.corpo as Sessao).conferido, null);
    assert.equal((await chamar('POST', `/caixa/sessoes/${sessaoId}/reabrir`, tokA)).status, 409, 'já aberto');
    const semQuebra = ((await chamar('GET', '/lancamentos', tokA)).corpo as { descricao: string }[]).filter((x) => x.descricao.startsWith('Quebra de caixa'));
    assert.equal(semQuebra.length, 0, 'reabrir desfaz a quebra do fechamento anterior');

    // Fechamento com conferência por forma: dinheiro confere; Pix com R$ 1 a menos (quebra); deixa R$ 20 e o resto vai para o Cofre
    type LinhaConf = { chave: string; nome: string; sistema: number; dinheiro: boolean };
    const linhasConf = ((await chamar('GET', `/caixa/sessoes/${sessaoId}/conferencia`, tokOp)).corpo as { linhas: LinhaConf[] }).linhas;
    const linDinheiro = linhasConf.find((l) => l.dinheiro)!;
    const linPix = linhasConf.find((l) => l.nome === 'Pix')!;
    assert.equal(linDinheiro.sistema, 70, 'dinheiro esperado na gaveta');
    assert.ok(linPix && linPix.sistema > 0, 'Pix teve movimento');
    assert.ok(!linhasConf.some((l) => l.nome === 'Boleto bancário'), 'boleto a prazo não entra na conferência');
    const cofreAntes = (await saldos())[cofreId];
    const conf = await chamar('POST', `/caixa/sessoes/${sessaoId}/fechar`, tokOp, {
      conferencia: [{ chave: linDinheiro.chave, conferido: 70 }, { chave: linPix.chave, conferido: linPix.sistema - 1 }],
      deixar: 20,
    });
    assert.equal(conf.status, 200, JSON.stringify(conf.corpo));
    const fechadaConf = conf.corpo as Sessao & { deixado: number; conferencia: { nome: string; diferenca: number }[] };
    assert.equal(fechadaConf.deixado, 20);
    assert.equal(fechadaConf.conferencia.find((l) => l.nome === 'Pix')!.diferenca, -1);
    assert.equal((await caixas())[0].valorGaveta, 20, 'a próxima abertura parte do que ficou na gaveta');
    assert.equal(Math.round(((await saldos())[cofreId] - cofreAntes) * 100) / 100, 50, 'R$ 50 retirados para o Cofre');
    const quebras = ((await chamar('GET', '/lancamentos', tokA)).corpo as { descricao: string; tipo: string; valor: number }[]).filter((x) => x.descricao.startsWith('Quebra de caixa'));
    assert.deepEqual(quebras.map((q) => [q.tipo, q.valor]), [['despesa', 1]], 'quebra do Pix lançada como despesa');
    // Reabrir desfaz a quebra e a retirada
    assert.equal((await chamar('POST', `/caixa/sessoes/${sessaoId}/reabrir`, tokA)).status, 200);
    assert.equal(((await chamar('GET', '/lancamentos', tokA)).corpo as { descricao: string }[]).filter((x) => x.descricao.startsWith('Quebra de caixa')).length, 0);
    assert.equal((await saldos())[cofreId], cofreAntes, 'a retirada para o Cofre foi desfeita');

    assert.equal((await chamar('POST', `/caixa/sessoes/${sessaoId}/fechar`, tokOp, { conferido: 65 })).status, 200);
    // Estorno com o caixa do pagamento fechado: precisa de um caixa aberto (devolução)
    assert.equal((await chamar('POST', '/caixa/estornar', tokOp, { lancamentoId: l5, numero: 1, categoriaId: catDespesa })).status, 400);
    const reaberta = await chamar('POST', '/caixa/abrir', tokA, { contaId: gavetaId, valor: 65 });
    assert.equal(reaberta.status, 201, JSON.stringify(reaberta.corpo));
    assert.equal((reaberta.corpo as Sessao).movimentos.length, 1, 'só a abertura');
    const novaSessao = (reaberta.corpo as Sessao).id;
    assert.equal((await chamar('POST', `/caixa/sessoes/${sessaoId}/reabrir`, tokA)).status, 409, 'com o caixa aberto, não reabre');
    assert.equal((await chamar('POST', '/caixa/estornar', tokOp, { lancamentoId: l5, numero: 1, sessaoId: novaSessao })).status, 400, 'devolução pede a categoria');
    const dev = await chamar('POST', '/caixa/estornar', tokOp, { lancamentoId: l5, numero: 1, sessaoId: novaSessao, categoriaId: catDespesa, observacao: 'Cliente desistiu' });
    assert.equal(dev.status, 200, JSON.stringify(dev.corpo));
    assert.equal(dev.corpo.modo, 'devolucao');
    const sd = (await chamar('GET', `/caixa/sessoes/${novaSessao}`, tokA)).corpo as Sessao & { resumo: { devolucoes: Record<string, number> } };
    assert.equal(sd.resumo.devolucoes.dinheiro, 20);
    assert.equal(sd.resumo.gaveta, 45, '65 − 20 devolvidos');
    assert.equal((await chamar('GET', `/caixa/sessoes/${sessaoId}`, tokA)).corpo.sistema, 70, 'o caixa fechado não muda');
    assert.ok((await recs(l5)).pagos[0].devolvido, 'pagamento marcado como devolvido');
    assert.equal((await chamar('POST', '/caixa/estornar', tokOp, { lancamentoId: l5, numero: 1, sessaoId: novaSessao, categoriaId: catDespesa })).status, 409, 'não devolve duas vezes');
    assert.equal((await chamar('GET', '/caixa/sessoes', tokA)).corpo.length, 2);
    assert.equal((await chamar('GET', '/caixa/sessoes', tokB)).corpo.length, 0, 'outra empresa não vê');
    assert.equal((await caixas(tokB)).length, 1, 'a empresa B tem o próprio caixa (a gaveta já nasce como caixa)');
    assert.equal((await chamar('DELETE', `/contas-financeiras/${gavetaId}`, tokA)).status, 400);
    await chamar('POST', `/caixa/sessoes/${novaSessao}/fechar`, tokA, { conferido: 45 });
    const sAntiga = (await chamar('GET', `/caixa/sessoes/${sessaoId}`, tokA)).corpo as { abertaEm: string };
    const diaAntigo = new Date(sAntiga.abertaEm).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
    // Com o caixa fechado, qualquer abertura pode ser reaberta (inclusive a mais antiga); depois fecha de novo
    const antiga = await chamar('POST', `/caixa/sessoes/${sessaoId}/reabrir`, tokA);
    assert.equal(antiga.status, 200, `reabre a abertura mais antiga: ${JSON.stringify(antiga.corpo)}`);
    assert.equal((await chamar('POST', `/caixa/sessoes/${novaSessao}/reabrir`, tokA)).status, 409, 'com o caixa aberto, não reabre outra');
    // Caixa antigo reaberto (já tem abertura depois): o que fica na gaveta continua o do fechamento original (R$ 65)
    const confAntiga = (await chamar('GET', `/caixa/sessoes/${sessaoId}/conferencia`, tokA)).corpo as { deixadoTravado: number | null };
    assert.equal(confAntiga.deixadoTravado, 65, 'deixar na gaveta travado no valor original');
    assert.equal((await chamar('POST', `/caixa/sessoes/${sessaoId}/fechar`, tokA, { conferido: 60 })).status, 400, 'dinheiro conferido não cobre o que ficou na gaveta');
    const refechada = await chamar('POST', `/caixa/sessoes/${sessaoId}/fechar`, tokA, { conferido: 65, deixar: 10 });
    assert.equal(refechada.status, 200, JSON.stringify(refechada.corpo));
    assert.equal((refechada.corpo as Sessao & { deixado: number }).deixado, 65, 'mantém o valor que a abertura seguinte usou');
    // A quebra do novo fechamento sai com a data daquele caixa (não a de hoje)
    const quebraAntiga = ((await chamar('GET', '/lancamentos', tokA)).corpo as { descricao: string; competencia: string }[]).filter((x) => x.descricao.startsWith('Quebra de caixa'));
    assert.ok(quebraAntiga.length > 0 && quebraAntiga.every((q) => q.competencia === diaAntigo), `quebra com a data do caixa: ${JSON.stringify(quebraAntiga)}`);
    await chamar('DELETE', `/usuarios/${criado.corpo.usuario.id}`, tokA);
  });

  await passo('ERP: contas padrão por operação (recebimentos = conta padrão, caixa usa as da tela, exclusão protegida)', async () => {
    type Padroes = Record<'recebimentos' | 'pagamentos' | 'suprimento' | 'sangria', string | null>;
    type C = { id: string; nome: string; sistema: string; padrao: boolean };
    const contasB = (await chamar('GET', '/contas-financeiras', tokB)).corpo as C[];
    const cofreB = contasB.find((c) => c.sistema === 'cofre')!.id;
    // Empresa nova: tudo no Cofre (que é a conta padrão)
    const ini = (await chamar('GET', '/contas-padrao', tokB)).corpo as Padroes;
    assert.deepEqual(ini, { recebimentos: cofreB, pagamentos: cofreB, suprimento: cofreB, sangria: cofreB });
    const banco = await chamar('POST', '/contas-financeiras', tokB, { tipo: 'corrente', nome: 'Banco B', banco: 'Itaú', agencia: '1', conta: '9', modalidade: 'PJ', inicio: '2026-01-01' });
    assert.equal(banco.status, 201, JSON.stringify(banco.corpo));
    const gaveta = contasB.find((c) => c.sistema === 'caixa')!.id;
    assert.equal((await chamar('PUT', '/contas-padrao', tokB, { sangria: gaveta })).status, 400, 'caixinha não serve');
    const salvo = await chamar('PUT', '/contas-padrao', tokB, { recebimentos: banco.corpo.id, sangria: banco.corpo.id });
    assert.equal(salvo.status, 200, JSON.stringify(salvo.corpo));
    assert.deepEqual(salvo.corpo, { recebimentos: banco.corpo.id, pagamentos: cofreB, suprimento: cofreB, sangria: banco.corpo.id });
    assert.equal(((await chamar('GET', '/contas-financeiras', tokB)).corpo as C[]).find((c) => c.padrao)!.id, banco.corpo.id, 'recebimentos vira a conta padrão');
    // Marcar outra conta como padrão na lista também muda a de recebimentos
    assert.equal((await chamar('POST', `/contas-financeiras/${cofreB}/padrao`, tokB)).status, 200);
    assert.equal(((await chamar('GET', '/contas-padrao', tokB)).corpo as Padroes).recebimentos, cofreB);
    // Conta em uso numa operação não se exclui
    const exc = await chamar('DELETE', `/contas-financeiras/${banco.corpo.id}`, tokB);
    assert.equal(exc.status, 409);
    assert.match(exc.corpo.erro, /sangria/);
    // Sangria sem conta informada vai para a conta da tela (o banco)
    const abre = await chamar('POST', '/caixa/abrir', tokB, { contaId: gaveta, valor: 0 });
    assert.equal(abre.status, 201, JSON.stringify(abre.corpo));
    const sup = await chamar('POST', `/caixa/sessoes/${abre.corpo.id}/suprimento`, tokB, { valor: 30, observacao: '' });
    assert.equal(sup.status, 200, JSON.stringify(sup.corpo));
    const sg = await chamar('POST', `/caixa/sessoes/${abre.corpo.id}/sangria`, tokB, { valor: 10, observacao: '' });
    assert.equal(sg.status, 200, JSON.stringify(sg.corpo));
    const transf = (await chamar('GET', '/financeiro/transferencias', tokB)).corpo as { contaOrigemId: string; contaDestinoId: string; valor: number }[];
    assert.ok(transf.some((t) => t.contaOrigemId === cofreB && t.valor === 30), 'suprimento sai do Cofre');
    assert.ok(transf.some((t) => t.contaDestinoId === banco.corpo.id && t.valor === 10), 'sangria vai para o banco');
    assert.equal((await chamar('POST', `/caixa/sessoes/${abre.corpo.id}/fechar`, tokB, { conferido: 20 })).status, 200);
  });

  await passo('ERP: ordens de serviço na API (número da empresa, dados completos, importação do navegador, isolamento)', async () => {
    type Os = { id: string; numero: number; situacao: string; clienteId: string; dataInicio: string; servicos: { descricao: string }[]; observacoes: string };
    const nova = (extra: Record<string, unknown> = {}) => ({
      id: randomUUID(),
      numero: 0,
      situacao: 'aberta',
      clienteId: pessoaA,
      dataInicio: '2026-10-20',
      dataConclusao: '',
      servicos: [{ id: 'x', descricao: 'Troca de óleo', quantidade: 1, valorUnitario: 80 }],
      produtos: [],
      observacoes: 'Cliente aguarda',
      ...extra,
    });
    const o1 = nova();
    const c1 = await chamar('PUT', `/ordens-servico/${o1.id}`, tokA, o1);
    assert.equal(c1.status, 200, JSON.stringify(c1.corpo));
    assert.equal((c1.corpo as Os).numero, 1, 'a API gera o número');
    assert.equal((c1.corpo as Os).servicos[0].descricao, 'Troca de óleo', 'itens guardados');
    const alt = await chamar('PUT', `/ordens-servico/${o1.id}`, tokA, { ...c1.corpo, situacao: 'andamento', numero: 99 });
    assert.equal((alt.corpo as Os).numero, 1, 'o número não muda');
    assert.equal((alt.corpo as Os).situacao, 'andamento');
    // Importação do navegador: mantém id e número; o que já existe é ignorado; a sequência segue do maior
    const antigas = [nova({ numero: 5, observacoes: 'antiga 5' }), nova({ numero: 1, observacoes: 'número repetido' }), { ...c1.corpo }];
    const imp = await chamar('POST', '/ordens-servico/importar', tokA, { ordens: antigas });
    assert.equal(imp.status, 200, JSON.stringify(imp.corpo));
    assert.equal(imp.corpo.importadas, 2);
    const lista = (await chamar('GET', '/ordens-servico', tokA)).corpo as Os[];
    assert.equal(lista.find((x) => x.observacoes === 'antiga 5')!.numero, 5, 'mantém o número');
    const repetida = lista.find((x) => x.observacoes === 'número repetido')!.numero;
    assert.ok(repetida !== 1 && repetida !== 5, 'número já usado ganha um novo');
    assert.equal(new Set(lista.map((x) => x.numero)).size, lista.length, 'sem número repetido');
    const o2 = nova();
    assert.equal(((await chamar('PUT', `/ordens-servico/${o2.id}`, tokA, o2)).corpo as Os).numero, 6, 'continua do maior número');
    // Notificações: só o resumo (3 OS em aberto de R$ 80 cada; a em andamento não conta)
    const notif = await chamar('GET', '/notificacoes', tokA);
    assert.equal(notif.status, 200, JSON.stringify(notif.corpo));
    assert.deepEqual(notif.corpo.osAbertas, { quantidade: 3, valor: 240, maisAntiga: '2026-10-20' });
    assert.deepEqual(notif.corpo.caixasAbertos, [], 'nenhum caixa aberto há mais de 24 h');
    assert.equal((await chamar('GET', '/notificacoes', tokB)).corpo.osAbertas, null, 'outra empresa não conta');
    // Outra empresa não vê nem altera
    assert.equal(((await chamar('GET', '/ordens-servico', tokB)).corpo as Os[]).length, 0);
    assert.equal((await chamar('DELETE', `/ordens-servico/${o1.id}`, tokB)).status, 404);
    assert.equal((await chamar('PUT', `/ordens-servico/${o1.id}`, tokA, { ...o1, dataInicio: 'ontem' })).status, 400, 'data inválida');
    assert.equal((await chamar('DELETE', `/ordens-servico/${o1.id}`, tokA)).status, 200);
    assert.equal(((await chamar('GET', '/ordens-servico', tokA)).corpo as Os[]).some((x) => x.id === o1.id), false);
  });

  await passo('ERP: orçamentos de serviço (número próprio, sem faturamento, conversão em OS e vínculo)', async () => {
    type Orc = { id: string; numero: number; situacao: string; dataInicio: string; dataPrevista: string; osId?: string; osNumero?: number; servicos: { descricao: string }[]; receitaId?: string };
    const orc = {
      id: randomUUID(),
      numero: 0,
      situacao: 'aberto',
      clienteId: pessoaA,
      dataInicio: '2026-11-17',
      dataPrevista: '2026-11-24',
      servicos: [{ id: 'x', descricao: 'Revisão', quantidade: 1, valorUnitario: 200 }],
      produtos: [],
      // Campos de OS que o orçamento não tem: a API descarta
      receitaId: randomUUID(),
      estoqueBaixado: true,
    };
    const c = await chamar('PUT', `/orcamentos-servico/${orc.id}`, tokA, orc);
    assert.equal(c.status, 200, JSON.stringify(c.corpo));
    const salvo = c.corpo as Orc & { estoqueBaixado?: boolean };
    assert.equal(salvo.numero, 1, 'numeração própria do orçamento');
    assert.equal(salvo.dataPrevista, '2026-11-24', 'validade');
    assert.equal(salvo.receitaId, undefined, 'sem conta a receber');
    assert.equal(salvo.estoqueBaixado, undefined, 'sem baixa de estoque');
    assert.equal((await chamar('PUT', `/orcamentos-servico/${orc.id}`, tokA, { ...salvo, situacao: 'convertido' })).status, 400, 'convertido sem a OS');
    // Conversão: a OS gravada e o orçamento com o vínculo (a lista traz o número da OS)
    const os = { id: randomUUID(), numero: 0, situacao: 'aberta', clienteId: pessoaA, dataInicio: '2026-11-17', servicos: salvo.servicos, produtos: [], orcamentoId: orc.id };
    const osSalva = (await chamar('PUT', `/ordens-servico/${os.id}`, tokA, os)).corpo as { numero: number };
    const conv = await chamar('PUT', `/orcamentos-servico/${orc.id}`, tokA, { ...salvo, situacao: 'convertido', osId: os.id });
    assert.equal(conv.status, 200, JSON.stringify(conv.corpo));
    const lista = (await chamar('GET', '/orcamentos-servico', tokA)).corpo as Orc[];
    assert.equal(lista[0].osNumero, osSalva.numero, 'número da OS gerada');
    assert.equal((await chamar('PUT', `/orcamentos-servico/${randomUUID()}`, tokA, { ...orc, id: undefined, osId: randomUUID() })).status, 404, 'OS inexistente');
    // OS excluída: o orçamento perde o vínculo e continua
    assert.equal((await chamar('DELETE', `/ordens-servico/${os.id}`, tokA)).status, 200);
    assert.equal(((await chamar('GET', '/orcamentos-servico', tokA)).corpo as Orc[])[0].osId, undefined);
    // Outra empresa não vê nem exclui
    assert.equal(((await chamar('GET', '/orcamentos-servico', tokB)).corpo as Orc[]).length, 0);
    assert.equal((await chamar('DELETE', `/orcamentos-servico/${orc.id}`, tokB)).status, 404);
    assert.equal((await chamar('DELETE', `/orcamentos-servico/${orc.id}`, tokA)).status, 204);
  });

  await passo('ERP: cadastro de serviços (paginado, busca do combo, situação, exclusão, importação)', async () => {
    type Sv = { id: string; codigo: number; descricao: string; tipo: string; valor: number; custo: number; ativo: boolean };
    type Pagina = { itens: Sv[]; total: number; contagens: Record<string, number>; existe: boolean };
    const pagina = async (q = '', tok = tokA) => (await chamar('GET', `/servicos/pagina?${q}`, tok)).corpo as Pagina;
    assert.equal((await pagina()).existe, false, 'empresa sem serviços');
    assert.equal((await chamar('POST', '/servicos', tokA, { descricao: '  ', valor: 10 })).status, 400, 'nome obrigatório');
    const a = await chamar('POST', '/servicos', tokA, { descricao: 'Alinhamento', codigoInterno: 'AL1', valor: 80.555, custo: 20 });
    assert.equal(a.status, 201, JSON.stringify(a.corpo));
    assert.equal(a.corpo.valor, 80.56, 'valor em centavos');
    assert.ok(a.corpo.codigo > 0, 'código da empresa');
    const t = (await chamar('POST', '/servicos', tokA, { descricao: 'Frete terceirizado', tipo: 'tomado', valor: 30 })).corpo as Sv;
    const b = (await chamar('POST', '/servicos', tokA, { descricao: 'Balanceamento', valor: 50 })).corpo as Sv;
    const p1 = await pagina('limite=2&ordem=descricao');
    assert.deepEqual([p1.total, p1.itens.length, p1.itens[0].descricao], [3, 2, 'Alinhamento'], 'paginado e ordenado');
    assert.equal((await pagina('busca=al1')).total, 1, 'busca pelo código interno');
    // Combo da OS: sem "tomado" nem inativo; o já escolhido vem pelo id
    assert.equal((await chamar('PATCH', '/servicos/situacao', tokA, { ids: [b.id], ativo: false })).corpo.alterados, 1);
    assert.deepEqual((await pagina('aba=inativo')).contagens, { todos: 3, ativo: 2, inativo: 1 });
    const combo = (await chamar('GET', '/servicos/busca', tokA)).corpo as Sv[];
    assert.deepEqual(combo.map((s) => s.descricao), ['Alinhamento'], 'só prestado e ativo');
    assert.equal(((await chamar('GET', `/servicos/busca?busca=zzz&ids=${b.id}`, tokA)).corpo as Sv[])[0]?.id, b.id, 'escolhido pelo id');
    const alt = await chamar('PUT', `/servicos/${a.corpo.id}`, tokA, { descricao: 'Alinhamento 3D', valor: 90, custo: 25, ativo: true });
    assert.deepEqual([alt.status, alt.corpo.descricao, alt.corpo.codigo], [200, 'Alinhamento 3D', a.corpo.codigo], 'alterado, mesmo código');
    // Outra empresa não vê nem altera
    assert.equal((await pagina('', tokB)).total, 0);
    assert.equal((await chamar('PUT', `/servicos/${a.corpo.id}`, tokB, { descricao: 'x' })).status, 404);
    // Importação do navegador: mantém o id e ignora o que já existe
    const local = { id: randomUUID(), codigo: 7, descricao: 'Troca de óleo', valor: 40, ativo: true, criadoEm: '2026-11-01T00:00:00Z' };
    assert.equal((await chamar('POST', '/servicos/importar', tokA, { servicos: [local, { ...t }] })).corpo.importados, 1);
    assert.equal((await chamar('POST', '/servicos/importar', tokA, { servicos: [local] })).corpo.importados, 0, 'importa uma vez só');
    assert.ok((await pagina('busca=óleo')).itens.some((s) => s.id === local.id));
    assert.equal((await chamar('DELETE', '/servicos', tokA, { ids: [b.id, t.id, local.id] })).corpo.excluidos, 3);
    assert.equal((await pagina()).total, 1);
  });

  await passo('ERP: marcas em lista paginada (abas, busca, ordenação, produtos vinculados, isolamento)', async () => {
    type M = { id: string; nome: string; ativo: boolean; produtos: number };
    type Pagina = { itens: M[]; total: number; contagens: Record<string, number>; existe: boolean };
    const pagina = async (q = '', tok = tokA) => (await chamar('GET', `/estoque/marcas/pagina?${q}`, tok)).corpo as Pagina;
    const antes = (await pagina('aba=todos')).contagens.todos;
    const nomes = ['Zeta', 'Alfa', 'Beta', 'Ômega'];
    const criadas = [];
    for (const nome of nomes) criadas.push((await chamar('POST', '/estoque/marcas', tokA, { nome })).corpo as M);
    await chamar('PUT', `/estoque/marcas/${criadas[0].id}`, tokA, { nome: 'Zeta', ativo: false });
    const p1 = await pagina('limite=2');
    assert.equal(p1.itens.length, 2, 'paginado');
    assert.equal(p1.contagens.todos, antes + 4);
    assert.equal(p1.contagens.inativo >= 1, true);
    assert.ok(p1.itens.every((m) => m.ativo && typeof m.produtos === 'number'), 'aba ativo por padrão, com produtos vinculados');
    assert.deepEqual((await pagina('aba=inativo&busca=zet')).itens.map((m) => m.nome), ['Zeta'], 'busca na aba');
    const desc = await pagina('aba=todos&busca=a&ordem=nome&direcao=desc&limite=500');
    assert.equal(desc.itens[0].nome.toLowerCase() >= desc.itens[desc.itens.length - 1].nome.toLowerCase(), true, 'ordem decrescente');
    assert.equal((await pagina('busca=alfa', tokB)).total, 0, 'outra empresa não vê');
    for (const m of criadas) await chamar('DELETE', `/estoque/marcas/${m.id}`, tokA);
    assert.equal((await pagina('aba=todos')).contagens.todos, antes);
  });

  await passo('ERP: categorias e unidades em lista paginada (busca, ordem, produtos vinculados)', async () => {
    type Pagina = { itens: { id: string; nome?: string; sigla?: string; descricao?: string; ativo: boolean; produtos: number }[]; total: number; contagens: Record<string, number>; existe: boolean };
    const cats = (await chamar('GET', '/estoque/categorias/pagina?aba=todos&limite=500', tokA)).corpo as Pagina;
    assert.ok(cats.existe && cats.itens.length === cats.contagens.todos, 'categorias paginadas');
    const revenda = cats.itens.find((c) => c.nome === 'Mercadoria para Revenda');
    assert.ok(revenda && revenda.produtos > 0, 'categoria em uso traz a quantidade de produtos');
    const un = (await chamar('GET', '/estoque/unidades/pagina?busca=unidade&limite=500', tokA)).corpo as Pagina;
    // (um passo anterior renomeia a UN para UND: procura pela descrição)
    const unidade = un.itens.find((u) => u.descricao === 'Unidade');
    assert.ok(unidade, 'busca pela descrição');
    assert.ok(unidade!.produtos > 0, 'unidade em uso traz a quantidade de produtos');
    assert.equal(((await chamar('GET', '/estoque/unidades/pagina?busca=kg', tokA)).corpo as Pagina).itens.every((u) => /kg/i.test(`${u.sigla} ${u.descricao}`)), true, 'busca pela sigla');
    const desc = (await chamar('GET', '/estoque/unidades/pagina?ordem=descricao&direcao=desc&limite=3', tokA)).corpo as Pagina;
    assert.equal(desc.itens.length, 3);
    assert.ok(desc.itens[0].descricao!.toLowerCase() >= desc.itens[2].descricao!.toLowerCase(), 'ordem pela descrição');
    assert.equal(((await chamar('GET', '/estoque/categorias/pagina?busca=revenda', tokB)).corpo as Pagina).total, 0, 'outra empresa não vê');
  });

  await passo('ERP: variações em lista paginada (busca pela opção, ordem, produtos vinculados)', async () => {
    type V = { id: string; descricao: string; opcoes: { nome: string }[]; produtos: number };
    type Pagina = { itens: V[]; total: number; existe: boolean };
    const pagina = async (q = '', tok = tokA) => (await chamar('GET', `/estoque/variacoes/pagina?${q}`, tok)).corpo as Pagina;
    const todas = await pagina('limite=500');
    assert.ok(todas.existe && todas.total >= 2 && todas.itens.length === todas.total);
    assert.equal((await pagina('limite=1')).itens.length, 1, 'paginado');
    // (a Cor é excluída num passo anterior: procura pela opção "Média" do Tamanho pizza)
    const media = await pagina('busca=dia');
    assert.deepEqual(media.itens.map((v) => v.descricao), ['Tamanho pizza'], 'busca pela opção');
    const porUso = await pagina('ordem=produtos&direcao=desc&limite=500');
    assert.ok(porUso.itens[0].produtos >= porUso.itens[porUso.itens.length - 1].produtos, 'ordem por produtos');
    assert.equal((await pagina('', tokB)).itens.some((v) => todas.itens.some((x) => x.id === v.id)), false, 'outra empresa não vê');
  });

  await passo('ERP: configuração de emissão de NF-e e NFC-e na API (CSC cifrado, só o administrador altera)', async () => {
    const ler = async (tok = tokA) => (await chamar('GET', '/configuracao-notas', tok)).corpo;
    assert.deepEqual(await ler(), { nfe: null, nfce: null, nfse: null }, 'empresa nova sem configuração');
    assert.equal((await chamar('PUT', '/configuracao-notas/nfce', tokA, { idCsc: '1', csc: '' })).status, 400, 'CSC obrigatório na primeira vez');
    const nfce = await chamar('PUT', '/configuracao-notas/nfce', tokA, { jaEmite: false, idCsc: '000001', csc: 'TOKEN-SECRETO' });
    assert.equal(nfce.status, 200, JSON.stringify(nfce.corpo));
    assert.deepEqual(nfce.corpo.nfce, { ambiente: 'homologacao', jaEmite: false, idCsc: '000001', serie: '1', ultimoNumero: '0', ultimoNumeroHomologacao: '0', cscConfigurado: true });
    assert.ok(!JSON.stringify(await ler()).includes('TOKEN-SECRETO'), 'o CSC nunca volta');
    // Em branco mantém o CSC já informado
    assert.equal((await chamar('PUT', '/configuracao-notas/nfce', tokA, { jaEmite: true, idCsc: '000002', csc: '', serie: '2', ultimoNumero: '150' })).corpo.nfce.cscConfigurado, true);
    assert.equal((await chamar('PUT', '/configuracao-notas/nfe', tokA, { jaEmitiu: true, serie: '', ultimoNumero: '10' })).status, 400, 'série obrigatória');
    assert.deepEqual((await chamar('PUT', '/configuracao-notas/nfe', tokA, { jaEmitiu: true, serie: '1', ultimoNumero: '10' })).corpo.nfe, { jaEmitiu: true, serie: '1', ultimoNumero: '10' });
    // Importação do navegador não sobrescreve o que já está na API
    const imp = (await chamar('POST', '/configuracao-notas/importar', tokA, { nfe: { jaEmitiu: false, serie: '', ultimoNumero: '' }, nfce: { jaEmite: false, idCsc: '9', csc: 'X' } })).corpo;
    assert.equal(imp.nfce.idCsc, '000002');
    assert.equal(imp.nfe.ultimoNumero, '10');
    // Outra empresa: importa a dela
    assert.deepEqual(await ler(tokB), { nfe: null, nfce: null, nfse: null }, 'por empresa');
    const impB = (await chamar('POST', '/configuracao-notas/importar', tokB, { nfce: { jaEmite: false, idCsc: '7', csc: 'B' } })).corpo;
    assert.equal(impB.nfce.idCsc, '7');
    assert.equal(impB.nfe, null);
  });

  await passo('ERP: PDVs instalados (série própria, diferente da do PDV online; vínculo da máquina por token; numeração do terminal só cresce)', async () => {
    type Pdv = { id: string; nome: string; serie: number; ultimoNumero: number; proximoNumero: number; ativo: boolean; instalado: boolean; vinculado: boolean; maquina: { nome: string; sistema: string; appVersao: string } | null };
    const terminal = async (rota: string, token: string, tokPdv: string, corpo: unknown = {}) => {
      const r = await fetch(`${base}/pdvs-instalados/terminal/${rota}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-pdv-token': tokPdv },
        body: JSON.stringify(corpo),
      });
      return { status: r.status, corpo: await r.json() };
    };
    // A série do PDV online da empresa A é a 2 (passo anterior); a B não configurou: a 1
    assert.deepEqual((await chamar('GET', '/pdvs-instalados', tokA)).corpo, { serieOnline: 2, pdvs: [] });
    const online = await chamar('POST', '/pdvs-instalados', tokA, { nome: 'Caixa 01', serie: 2 });
    assert.equal(online.status, 409, 'série do PDV online');
    assert.ok(online.corpo.campos.serie);
    const c1 = await chamar('POST', '/pdvs-instalados', tokA, { nome: 'Caixa 01', serie: 10 });
    assert.equal(c1.status, 201, JSON.stringify(c1.corpo));
    assert.deepEqual([c1.corpo.ultimoNumero, c1.corpo.proximoNumero, c1.corpo.vinculado, c1.corpo.instalado, c1.corpo.maquina], [0, 1, false, false, null]);
    assert.equal((await chamar('POST', '/pdvs-instalados', tokA, { nome: 'Caixa 02', serie: 10 })).status, 409, 'série repetida');
    assert.equal((await chamar('POST', '/pdvs-instalados', tokA, { nome: 'CAIXA 01', serie: 20 })).status, 409, 'nome repetido');
    assert.ok((await chamar('POST', '/pdvs-instalados', tokA, { nome: 'Caixa 02', serie: 890 })).corpo.campos.serie, 'série reservada pela SEFAZ');
    const c2 = await chamar('POST', '/pdvs-instalados', tokA, { nome: 'Caixa 02', serie: 11, ultimoNumero: 500 });
    assert.equal(c2.corpo.proximoNumero, 501, 'veio de outro sistema');
    // Antes de instalar, série e número ainda mudam
    const c2e = await chamar('PUT', `/pdvs-instalados/${c2.corpo.id}`, tokA, { nome: 'Caixa 02', serie: 12, ultimoNumero: 450 });
    assert.deepEqual([c2e.status, c2e.corpo.serie, c2e.corpo.ultimoNumero], [200, 12, 450]);
    // O PDV online não pode pegar a série de um PDV instalado
    const cfg = await chamar('PUT', '/configuracao-notas/nfce', tokA, { jaEmite: true, idCsc: '000002', csc: '', serie: '10', ultimoNumero: '150' });
    assert.deepEqual([cfg.status, !!cfg.corpo.campos?.serie], [409, true], 'série do Caixa 01');
    // Outra empresa não vê nem mexe
    assert.deepEqual((await chamar('GET', '/pdvs-instalados', tokB)).corpo, { serieOnline: 1, pdvs: [] });
    assert.equal((await chamar('DELETE', `/pdvs-instalados/${c1.corpo.id}`, tokB)).status, 404);
    assert.equal((await chamar('POST', `/pdvs-instalados/${c1.corpo.id}/vincular`, tokB, { maquinaId: 'maq-b' })).status, 404);

    // Instalação: a máquina escolhe o PDV e recebe o token (uma vez só)
    const maq1 = { maquinaId: 'maq-1', maquinaNome: 'CAIXA-01-PC', maquinaSistema: 'Windows 11', appVersao: '1.0.0' };
    const v1 = await chamar('POST', `/pdvs-instalados/${c1.corpo.id}/vincular`, tokA, maq1);
    assert.equal(v1.status, 200, JSON.stringify(v1.corpo));
    assert.match(v1.corpo.token, /^pdv_[\w-]{43}$/);
    assert.deepEqual([v1.corpo.pdv.vinculado, v1.corpo.pdv.instalado, v1.corpo.pdv.maquina], [true, true, { nome: 'CAIXA-01-PC', sistema: 'Windows 11', appVersao: '1.0.0' }]);
    const listaTexto = JSON.stringify((await chamar('GET', '/pdvs-instalados', tokA)).corpo);
    assert.ok(!listaTexto.includes(v1.corpo.token) && !listaTexto.includes('tokenHash') && !listaTexto.includes('maq-1'), 'token, hash e id da máquina não saem');
    assert.equal((await chamar('POST', `/pdvs-instalados/${c2.corpo.id}/vincular`, tokA, maq1)).status, 409, 'a máquina já tem PDV');
    assert.equal((await chamar('POST', `/pdvs-instalados/${c1.corpo.id}/vincular`, tokA, { ...maq1, maquinaId: 'maq-2' })).status, 409, 'o PDV já está em outra máquina');
    // Reinstalar na mesma máquina troca o token
    const v1b = await chamar('POST', `/pdvs-instalados/${c1.corpo.id}/vincular`, tokA, { ...maq1, appVersao: '1.0.1' });
    assert.equal(v1b.status, 200);
    assert.notEqual(v1b.corpo.token, v1.corpo.token);
    const antigo = await terminal('conferir', tokA, v1.corpo.token);
    assert.deepEqual([antigo.status, antigo.corpo.codigo], [403, 'terminal_desvinculado'], 'token antigo não vale');
    const conf = await terminal('conferir', tokA, v1b.corpo.token, { appVersao: '1.0.2' });
    assert.deepEqual([conf.status, conf.corpo.nome, conf.corpo.serie, conf.corpo.proximoNumero, conf.corpo.maquina.appVersao], [200, 'Caixa 01', 10, 1, '1.0.2']);
    assert.equal((await terminal('conferir', tokB, v1b.corpo.token)).status, 403, 'token de outra empresa');
    // A numeração é do terminal e só cresce
    assert.equal((await terminal('numeracao', tokA, v1b.corpo.token, { ultimoNumero: 5 })).corpo.ultimoNumero, 5);
    assert.equal((await terminal('numeracao', tokA, v1b.corpo.token, { ultimoNumero: 3 })).corpo.ultimoNumero, 5, 'não volta');
    // Depois de instalado: série e número travados; nome e situação mudam
    assert.equal((await chamar('PUT', `/pdvs-instalados/${c1.corpo.id}`, tokA, { nome: 'Caixa 01', serie: 13, ultimoNumero: 5 })).status, 409, 'série travada');
    assert.equal((await chamar('PUT', `/pdvs-instalados/${c1.corpo.id}`, tokA, { nome: 'Caixa 01', serie: 10, ultimoNumero: 0 })).status, 409, 'número travado');
    const inativo = await chamar('PUT', `/pdvs-instalados/${c1.corpo.id}`, tokA, { nome: 'Caixa da frente', serie: 10, ultimoNumero: 5, ativo: false });
    assert.deepEqual([inativo.status, inativo.corpo.nome, inativo.corpo.ativo, inativo.corpo.vinculado], [200, 'Caixa da frente', false, true]);
    // Exclusão: só o que nunca foi instalado
    assert.equal((await chamar('DELETE', `/pdvs-instalados/${c1.corpo.id}`, tokA)).status, 409, 'instalado não se exclui');
    assert.equal((await chamar('DELETE', `/pdvs-instalados/${c2.corpo.id}`, tokA)).status, 204);
    // Desvincular no site: a máquina deixa de emitir; o número continua
    const desv = await chamar('POST', `/pdvs-instalados/${c1.corpo.id}/desvincular`, tokA);
    assert.deepEqual([desv.status, desv.corpo.vinculado, desv.corpo.maquina, desv.corpo.ultimoNumero, desv.corpo.instalado], [200, false, null, 5, true]);
    assert.equal((await terminal('conferir', tokA, v1b.corpo.token)).status, 403, 'desvinculada');
    assert.equal((await chamar('POST', `/pdvs-instalados/${c1.corpo.id}/desvincular`, tokA)).status, 409, 'já desvinculado');
    assert.equal((await chamar('POST', `/pdvs-instalados/${c1.corpo.id}/vincular`, tokA, { maquinaId: 'maq-2' })).status, 409, 'inativo não se instala');
    await chamar('PUT', `/pdvs-instalados/${c1.corpo.id}`, tokA, { nome: 'Caixa da frente', serie: 10, ultimoNumero: 5, ativo: true });
    const v2 = await chamar('POST', `/pdvs-instalados/${c1.corpo.id}/vincular`, tokA, { maquinaId: 'maq-2', maquinaNome: 'NOVO-PC' });
    assert.deepEqual([v2.status, v2.corpo.pdv.proximoNumero, v2.corpo.pdv.maquina.nome], [200, 6, 'NOVO-PC'], 'outra máquina continua a numeração');
    const lista = (await chamar('GET', '/pdvs-instalados', tokA)).corpo.pdvs as Pdv[];
    assert.deepEqual(lista.map((p) => [p.nome, p.serie, p.vinculado]), [['Caixa da frente', 10, true]]);
  });

  await passo('ERP: configurações da frente de caixa (valor unitário, vendedor e cliente padrão obrigatório, por empresa)', async () => {
    type C = { permitirAlterarValor: boolean; exigirCpf: boolean; exigirCpfAcima: number; vendedorPadrao: { id: string; nome: string } | null; clientePadrao: { id: string; nome: string; documento: string } | null };
    const ler = async (tok = tokA) => (await chamar('GET', '/configuracao-pdv', tok)).corpo as C;
    // Empresa nova: CONSUMIDOR NÃO INFORMADO pré-cadastrado e já como cliente padrão
    const inicial = await ler();
    assert.equal(inicial.permitirAlterarValor, false);
    assert.deepEqual([inicial.exigirCpf, inicial.exigirCpfAcima], [false, 500], 'exigir CPF desligado, acima de R$ 500,00');
    assert.equal(inicial.vendedorPadrao, null);
    assert.equal(inicial.clientePadrao?.nome, 'CONSUMIDOR NÃO INFORMADO');
    const consumidorA = inicial.clientePadrao!.id;
    const consumidorB = (await ler(tokB)).clientePadrao!.id;
    assert.notEqual(consumidorA, consumidorB, 'um por empresa');
    // Cliente padrão obrigatório
    assert.equal((await chamar('PUT', '/configuracao-pdv', tokA, { permitirAlterarValor: true })).status, 400, 'sem cliente padrão');
    const vendedor = ((await chamar('GET', '/ordens-servico/responsaveis', tokA)).corpo as { id: string; nome: string }[])[0];
    const r = await chamar('PUT', '/configuracao-pdv', tokA, { permitirAlterarValor: true, vendedorPadraoId: vendedor.id, clientePadraoId: pessoaA });
    assert.equal(r.status, 200, JSON.stringify(r.corpo));
    assert.equal(r.corpo.permitirAlterarValor, true);
    const cpf = (await chamar('PUT', '/configuracao-pdv', tokA, { exigirCpf: true, exigirCpfAcima: 1000.555, clientePadraoId: pessoaA })).corpo;
    assert.deepEqual([cpf.exigirCpf, cpf.exigirCpfAcima], [true, 1000.56]);
    assert.equal((await chamar('PUT', '/configuracao-pdv', tokA, { exigirCpf: true, exigirCpfAcima: -1, clientePadraoId: pessoaA })).status, 400, 'valor negativo');
    await chamar('PUT', '/configuracao-pdv', tokA, { permitirAlterarValor: true, vendedorPadraoId: vendedor.id, clientePadraoId: pessoaA });
    assert.deepEqual(r.corpo.vendedorPadrao, vendedor);
    assert.equal(r.corpo.clientePadrao.nome, 'Cliente A1');
    // Cadastro de outra empresa não vale (RLS: não encontra)
    const vendB = ((await chamar('GET', '/ordens-servico/responsaveis', tokB)).corpo as { id: string }[])[0];
    assert.equal((await chamar('PUT', '/configuracao-pdv', tokA, { vendedorPadraoId: vendB.id, clientePadraoId: pessoaA })).status, 400, 'vendedor de outra empresa');
    assert.equal((await chamar('PUT', '/configuracao-pdv', tokA, { clientePadraoId: consumidorB })).status, 400, 'cliente de outra empresa');
    // O cliente padrão não pode ser excluído
    const ex = await chamar('DELETE', '/pessoas', tokA, { ids: [pessoaA] });
    assert.equal(ex.status, 400, JSON.stringify(ex.corpo));
    assert.match(ex.corpo.mensagem ?? ex.corpo.erro ?? JSON.stringify(ex.corpo), /cliente padrão da frente de caixa/);
    // Volta ao consumidor e limpa o vendedor
    const v = await chamar('PUT', '/configuracao-pdv', tokA, { permitirAlterarValor: false, clientePadraoId: consumidorA });
    assert.deepEqual(v.corpo, { ...inicial });
  });

  await passo('ERP: favoritos do usuário (menus e relatórios, por usuário, importação do navegador)', async () => {
    type F = { tipo: string; chave: string; rotulo: string };
    const lista = async (tok = tokA) => (await chamar('GET', '/favoritos', tok)).corpo as F[];
    assert.deepEqual(await lista(), [], 'sem favoritos');
    assert.equal((await chamar('POST', '/favoritos', tokA, { tipo: 'outro', chave: 'x' })).status, 400, 'tipo inválido');
    assert.equal((await chamar('POST', '/favoritos', tokA, { tipo: 'menu', chave: '/financeiro/contas-a-pagar', rotulo: 'Contas a pagar' })).status, 201);
    await chamar('POST', '/favoritos', tokA, { tipo: 'relatorio', chave: 'Fluxo de caixa diário' });
    await chamar('POST', '/favoritos', tokA, { tipo: 'menu', chave: '/financeiro/contas-a-pagar', rotulo: 'Contas a pagar' });
    assert.deepEqual((await lista()).map((f) => f.chave), ['/financeiro/contas-a-pagar', 'Fluxo de caixa diário'], 'sem repetir, na ordem');
    // Outro usuário da mesma empresa e outra empresa não veem
    const perfil = (await chamar('POST', '/usuarios/perfis', tokA, { nome: 'Favoritos', permissoes: ['vendas.vendas'] })).corpo;
    const fav = await chamar('POST', '/usuarios', tokA, { nome: 'Fav', usuario: 'fav.a', email: 'fav@a.com', perfilAcessoId: perfil.id });
    assert.equal(fav.status, 201);
    const tokFav = (await chamar('POST', '/auth/login', undefined, { usuario: 'fav.a', senha: senhaDoUltimoEmail() })).corpo.token;
    assert.deepEqual(await lista(tokFav), [], 'por usuário');
    assert.deepEqual(await lista(tokB), [], 'por empresa');
    // Libera a vaga do plano para os próximos passos (excluir o usuário apaga os favoritos dele)
    assert.equal((await chamar('DELETE', `/usuarios/${fav.corpo.usuario.id}`, tokA)).status < 300, true, 'exclui o usuário de teste');
    // Importação do navegador: ignora o que já existe
    const imp = await chamar('POST', '/favoritos/importar', tokA, { favoritos: [{ tipo: 'menu', chave: '/financeiro/contas-a-pagar', rotulo: 'Contas a pagar' }, { tipo: 'menu', chave: '/servicos', rotulo: 'Serviços' }] });
    assert.equal(imp.corpo.importados, 1);
    const del = await chamar('DELETE', '/favoritos', tokA, { tipo: 'relatorio', chave: 'Fluxo de caixa diário' });
    assert.deepEqual((del.corpo as F[]).map((f) => f.chave), ['/financeiro/contas-a-pagar', '/servicos']);
  });

  await passo('ERP: comissão por usuário nos itens da OS (serviços × produtos, desconto rateado, relatório)', async () => {
    type U = { id: string; nome: string; usuario: string; email: string; perfilAcessoId: string; notificacoes: boolean; ativo: boolean; comissaoProdutos: number; comissaoServicos: number };
    type Item = { id: string; comissao?: { percentual: number; valor: number } };
    const usuarios = async () => (await chamar('GET', '/usuarios', tokA)).corpo as U[];
    // Mecânico: usuário comum, responsável pelos itens da OS
    const perfilComum = (await chamar('POST', '/usuarios/perfis', tokA, { nome: 'Mecânico', permissoes: ['vendas.vendas'] })).corpo;
    const mec = await chamar('POST', '/usuarios', tokA, { nome: 'Mecânico', usuario: 'mec.a', email: 'mec@a.com', perfilAcessoId: perfilComum.id, comissaoServicos: 7.5 });
    assert.equal(mec.status, 201, JSON.stringify(mec.corpo));
    const tokMec = (await chamar('POST', '/auth/login', undefined, { usuario: 'mec.a', senha: senhaDoUltimoEmail() })).corpo.token;
    const op = (await usuarios()).find((u) => u.usuario === 'mec.a')!;
    assert.deepEqual([op.comissaoServicos, op.comissaoProdutos], [7.5, 0], 'comissão já no cadastro');
    const comissao = (u: U, servicos: number, produtos: number, metas: Record<string, unknown> = {}) =>
      chamar('PUT', `/usuarios/${u.id}`, tokA, { nome: u.nome, usuario: u.usuario, email: u.email, perfilAcessoId: u.perfilAcessoId, notificacoes: u.notificacoes, ativo: u.ativo, comissaoServicos: servicos, comissaoProdutos: produtos, ...metas });
    assert.equal((await comissao(op, 10, 5, { metaServicosAtiva: true, metaServicosValor: 0 })).status, 400, 'meta ativa sem valor');
    // Meta de serviços R$ 150 → 12% (será atingida); de produtos R$ 1.000 → 8% (não será)
    const metas = { metaServicosAtiva: true, metaServicosValor: 150, metaServicosComissao: 12, metaProdutosAtiva: true, metaProdutosValor: 1000, metaProdutosComissao: 8 };
    const r = await comissao(op, 10, 5, metas);
    assert.equal(r.status, 200, JSON.stringify(r.corpo));
    assert.deepEqual([r.corpo.comissaoServicos, r.corpo.comissaoProdutos], [10, 5]);
    assert.equal((await comissao(op, 101, 5)).status, 400, 'percentual acima de 100');
    assert.ok(((await chamar('GET', '/ordens-servico/responsaveis', tokA)).corpo as { id: string }[]).some((u) => u.id === op.id), 'responsáveis = usuários');
    // Busca no servidor: parte do nome, sem diferenciar acento e maiúscula
    const pedaco = op.nome.slice(0, 3).toUpperCase();
    assert.ok(((await chamar('GET', `/ordens-servico/responsaveis?busca=${encodeURIComponent(pedaco)}`, tokA)).corpo as { id: string }[]).some((u) => u.id === op.id), 'busca pelo nome');
    assert.equal(((await chamar('GET', '/ordens-servico/responsaveis?busca=zzqqxx', tokA)).corpo as unknown[]).length, 0, 'busca sem resultado');

    // Bruto 250 (serviço 2 × 100 + produto 50), desconto R$ 25 → cada item vale 90% na base da comissão
    const os = {
      id: randomUUID(),
      numero: 0,
      situacao: 'aberta',
      clienteId: pessoaA,
      clienteNome: 'Cliente A',
      dataInicio: '2026-10-21',
      dataConclusao: '',
      servicos: [{ id: 's1', descricao: 'Motor', quantidade: 2, valorUnitario: 100, responsavelId: op.id, responsavel: op.nome, comissao: { percentual: 99, valor: 999 } }],
      produtos: [{ id: 'p1', produtoId: 'prod-1', descricao: '', quantidade: 1, valorUnitario: 50, responsavelId: op.id, responsavel: op.nome }],
      desconto: 25,
      descontoTipo: 'valor',
    };
    const aberta = (await chamar('PUT', `/ordens-servico/${os.id}`, tokA, os)).corpo as { servicos: Item[] };
    assert.equal(aberta.servicos[0].comissao, undefined, 'OS em aberto não tem comissão (a enviada pelo front é ignorada)');
    const concluida = (await chamar('PUT', `/ordens-servico/${os.id}`, tokA, { ...aberta, situacao: 'concluida', dataConclusao: '2026-10-21' })).corpo as { servicos: Item[]; produtos: Item[] };
    assert.deepEqual(concluida.servicos[0].comissao, { percentual: 10, valor: 18, meta: { valor: 150, percentual: 12 } }, 'serviço: 10% de 180, com a meta gravada');
    assert.deepEqual(concluida.produtos[0].comissao, { percentual: 5, valor: 2.25, meta: { valor: 1000, percentual: 8 } }, 'produto: 5% de 45');

    // Mudar o % depois não altera a OS já concluída (nem ao salvá-la de novo)
    await comissao(op, 20, 20);
    const resalva = (await chamar('PUT', `/ordens-servico/${os.id}`, tokA, concluida)).corpo as { servicos: Item[] };
    assert.deepEqual(resalva.servicos[0].comissao, { percentual: 10, valor: 18, meta: { valor: 150, percentual: 12 } }, 'mantém o % e a meta gravados');

    const rel = await chamar('GET', '/ordens-servico/comissoes?de=2026-10-01&ate=2026-10-31', tokA);
    assert.equal(rel.status, 200, JSON.stringify(rel.corpo));
    type Rel = { usuarioId: string; baseServicos: number; comissaoServicos: number; baseProdutos: number; comissaoProdutos: number; itens: { tipo: string; percentual: number; metaAtingida: boolean }[]; metas: { tipo: string; total: number; atingida: boolean }[] };
    const doOp = (rel.corpo as Rel[]).find((u) => u.usuarioId === op.id)!;
    assert.deepEqual([doOp.baseServicos, doOp.comissaoServicos, doOp.baseProdutos, doOp.comissaoProdutos, doOp.itens.length], [180, 21.6, 45, 2.25, 2], 'serviço atingiu a meta: 12% de 180');
    assert.deepEqual(doOp.itens.map((i) => [i.tipo, i.percentual, i.metaAtingida]), [['servico', 12, true], ['produto', 5, false]]);
    assert.deepEqual(doOp.metas.map((m) => [m.tipo, m.total, m.atingida]), [['servico', 180, true], ['produto', 45, false]]);
    // Período com parte do mês: a meta continua medida pelo mês inteiro
    const parcial = (await chamar('GET', '/ordens-servico/comissoes?de=2026-10-21&ate=2026-10-21', tokA)).corpo as Rel[];
    assert.equal(parcial.find((u) => u.usuarioId === op.id)!.comissaoServicos, 21.6);
    assert.equal(((await chamar('GET', '/ordens-servico/comissoes?de=2026-11-01&ate=2026-11-30', tokA)).corpo as unknown[]).length, 0, 'fora do período');
    assert.equal((await chamar('GET', '/ordens-servico/comissoes?de=2026-10-31&ate=2026-10-01', tokA)).status, 400, 'período invertido');
    assert.equal((await chamar('GET', '/ordens-servico/comissoes?de=2026-10-01&ate=2026-10-31', tokB)).corpo.length, 0, 'outra empresa não vê');

    // Só administrador vê o relatório
    assert.equal((await chamar('GET', '/ordens-servico/comissoes?de=2026-10-01&ate=2026-10-31', tokMec)).status, 403);
    assert.equal((await chamar('GET', '/ordens-servico/responsaveis', tokMec)).status, 200, 'qualquer usuário lista os responsáveis');

    // Faturada não se exclui (desfaturar antes)
    const exclusao = await chamar('DELETE', `/ordens-servico/${os.id}`, tokA);
    assert.equal(exclusao.status, 409, 'OS faturada não é excluída');
    assert.match(exclusao.corpo.erro ?? exclusao.corpo.mensagem ?? JSON.stringify(exclusao.corpo), /faturada/);

    // Reaberta: perde a comissão e sai do relatório
    const reaberta = (await chamar('PUT', `/ordens-servico/${os.id}`, tokA, { ...resalva, situacao: 'andamento' })).corpo as { servicos: Item[] };
    assert.equal(reaberta.servicos[0].comissao, undefined);
    assert.equal(((await chamar('GET', '/ordens-servico/comissoes?de=2026-10-01&ate=2026-10-31', tokA)).corpo as unknown[]).length, 0);
  });

  await passo('ERP: agendador de relatórios (períodos, recorrência, permissões, envio em PDF por e-mail)', async () => {
    const { intervaloDoPeriodo, proximoEnvio } = await import('../modulos/erp/relatorios/calendario.js');
    const { enviarVencidos } = await import('../modulos/erp/relatorios/agendamentos.js');
    // Períodos relativos (22/10/2026 é quinta; a semana vai de domingo a sábado)
    assert.deepEqual(intervaloDoPeriodo('mes-atual', '2026-10-22'), { de: '2026-10-01', ate: '2026-10-31' });
    assert.deepEqual(intervaloDoPeriodo('ultima-semana', '2026-10-22'), { de: '2026-10-11', ate: '2026-10-17' });
    assert.deepEqual(intervaloDoPeriodo('proximo-mes', '2026-12-10'), { de: '2027-01-01', ate: '2027-01-31' });
    assert.deepEqual(intervaloDoPeriodo('ultimos-12-meses', '2026-10-22'), { de: '2025-10-01', ate: '2026-09-30' });
    // Próximo envio (horário de Brasília = UTC−3)
    const agora = new Date('2026-10-22T12:00:00-03:00');
    const iso = (d: Date | null) => d?.toISOString();
    assert.equal(iso(proximoEnvio({ unidade: 'dia', cada: 1 }, '07:00', '2026-10-22', agora)), '2026-10-23T10:00:00.000Z', '07:00 de hoje já passou: amanhã');
    assert.equal(iso(proximoEnvio({ unidade: 'dia', cada: 1 }, '18:30', '2026-10-22', agora)), '2026-10-22T21:30:00.000Z', 'ainda hoje');
    assert.equal(iso(proximoEnvio({ unidade: 'semana', cada: 2, dias: [1] }, '07:00', '2026-10-22', agora)), '2026-11-02T10:00:00.000Z', 'segunda da semana seguinte à próxima (a cada 2)');
    assert.equal(iso(proximoEnvio({ unidade: 'mes', cada: 1, modo: 'dia', dia: 31, ordem: 1, diaSemana: 1 }, '07:00', '2026-10-22', agora)), '2026-10-31T10:00:00.000Z');
    assert.equal(iso(proximoEnvio({ unidade: 'mes', cada: 1, modo: 'dia', dia: 31, ordem: 1, diaSemana: 1 }, '07:00', '2026-11-01', new Date('2026-11-01T00:00:00-03:00'))), '2026-11-30T10:00:00.000Z', 'mês sem dia 31: o último');
    assert.equal(iso(proximoEnvio({ unidade: 'mes', cada: 1, modo: 'ordinal', dia: 1, ordem: 1, diaSemana: 1 }, '07:00', '2026-10-22', agora)), '2026-11-02T10:00:00.000Z', 'primeira segunda-feira');
    assert.equal(iso(proximoEnvio({ unidade: 'mes', cada: 1, modo: 'ordinal', dia: 1, ordem: 5, diaSemana: 5 }, '07:00', '2026-10-22', agora)), '2026-10-30T10:00:00.000Z', 'última sexta-feira');
    assert.equal(iso(proximoEnvio({ unidade: 'ano', cada: 1, modo: 'dia', dia: 1, ordem: 1, diaSemana: 1, mes: 1 }, '07:00', '2026-10-22', agora)), '2027-01-01T10:00:00.000Z');

    // Usuário comum: não vê Comissões (restrito ao administrador). Libera a vaga do plano inativando o mecânico
    type U = { id: string; nome: string; usuario: string; email: string; perfilAcessoId: string; notificacoes: boolean };
    const mec = ((await chamar('GET', '/usuarios', tokA)).corpo as U[]).find((u) => u.usuario === 'mec.a')!;
    assert.equal((await chamar('PUT', `/usuarios/${mec.id}`, tokA, { nome: mec.nome, usuario: mec.usuario, email: mec.email, perfilAcessoId: mec.perfilAcessoId, notificacoes: mec.notificacoes, ativo: false })).status, 200);
    const perfil =(await chamar('POST', '/usuarios/perfis', tokA, { nome: 'Relatórios', permissoes: ['vendas.vendas'] })).corpo;
    assert.equal((await chamar('POST', '/usuarios', tokA, { nome: 'Analista', usuario: 'analista.a', email: 'analista@a.com', perfilAcessoId: perfil.id })).status, 201);
    const tokAna = (await chamar('POST', '/auth/login', undefined, { usuario: 'analista.a', senha: senhaDoUltimoEmail() })).corpo.token;
    const chaves = async (tok: string) => ((await chamar('GET', '/relatorios/agendaveis', tok)).corpo as { relatorios: { chave: string }[] }).relatorios.map((r) => r.chave);
    assert.ok((await chaves(tokA)).includes('comissoes'));
    assert.ok(!(await chaves(tokAna)).includes('comissoes'));
    assert.ok((await chaves(tokAna)).includes('dre-gerencial'));

    const novo = (relatorios: unknown[], extra: Record<string, unknown> = {}) => ({
      nome: 'Resultado do mês',
      relatorios,
      recorrencia: { unidade: 'semana', cada: 1, dias: [1, 4] },
      horario: '07:00',
      emails: ['Dono@A.com', 'dono@a.com', 'contador@a.com'],
      mensagem: 'Olá!\n\nSeguem os relatórios gerados no Rinocode ERP.',
      ...extra,
    });
    const dre = { relatorio: 'dre-gerencial', tipoPeriodo: 'competencia', periodo: 'mes-atual' };
    const comissoes = { relatorio: 'comissoes', tipoPeriodo: 'conclusao', periodo: 'ultimo-mes' };
    assert.equal((await chamar('POST', '/relatorios/agendamentos', tokAna, novo([comissoes]))).status, 403, 'usuário comum não agenda Comissões');
    assert.equal((await chamar('POST', '/relatorios/agendamentos', tokA, novo([]))).status, 400, 'sem relatório');
    assert.equal((await chamar('POST', '/relatorios/agendamentos', tokA, novo(Array(11).fill(dre)))).status, 400, 'até 10 relatórios');
    assert.equal((await chamar('POST', '/relatorios/agendamentos', tokA, novo([{ ...dre, tipoPeriodo: 'conclusao' }]))).status, 400, 'tipo de período do relatório');
    assert.equal((await chamar('POST', '/relatorios/agendamentos', tokA, novo([dre], { recorrencia: { unidade: 'semana', cada: 1, dias: [] } }))).status, 400, 'semanal sem dia');

    type Ag = { id: string; emails: string[]; ativo: boolean; proximoEnvio: string | null; resumo: string };
    const ag = await chamar('POST', '/relatorios/agendamentos', tokA, novo([dre, comissoes]));
    assert.equal(ag.status, 201, JSON.stringify(ag.corpo));
    const a1 = ag.corpo as Ag;
    assert.deepEqual(a1.emails, ['dono@a.com', 'contador@a.com'], 'e-mails sem repetição');
    assert.ok(a1.proximoEnvio, 'já calcula o próximo envio');
    assert.equal(a1.resumo, 'Enviar toda semana: segunda-feira, quinta-feira');
    const daAna = (await chamar('POST', '/relatorios/agendamentos', tokAna, novo([dre], { nome: 'DRE da Ana' }))).corpo as Ag;
    // Cada usuário vê os seus; o administrador vê todos
    assert.deepEqual(((await chamar('GET', '/relatorios/agendamentos', tokAna)).corpo as Ag[]).map((x) => x.id), [daAna.id]);
    assert.equal(((await chamar('GET', '/relatorios/agendamentos', tokA)).corpo as Ag[]).length, 2);
    assert.equal((await chamar('DELETE', `/relatorios/agendamentos/${a1.id}`, tokAna)).status, 404, 'não mexe no agendamento de outro');

    // Enviar agora: e-mail com os PDFs anexados
    const antes = emailsEmConsole.length;
    const envio = await chamar('POST', `/relatorios/agendamentos/${a1.id}/enviar`, tokA);
    assert.equal(envio.corpo.situacao, 'enviado', JSON.stringify(envio.corpo));
    const email = emailsEmConsole[antes] as (typeof emailsEmConsole)[number] & { anexos?: { nome: string; conteudo: Buffer }[] };
    assert.equal(email.para, 'dono@a.com, contador@a.com');
    assert.equal(email.assunto, 'Resultado do mês');
    assert.equal(email.anexos?.length, 2);
    assert.ok(email.anexos!.every((x) => x.nome.endsWith('.pdf') && x.conteudo.subarray(0, 4).toString() === '%PDF'), 'anexos em PDF');
    assert.match(email.anexos![0].nome, /^dre-gerencial_\d{4}-\d{2}-01_a_/);

    // Prévia do formulário (resumo + próximo envio)
    const previa = await chamar('POST', '/relatorios/agendamentos/previa', tokAna, { recorrencia: { unidade: 'mes', cada: 1, modo: 'dia', dia: 1 }, horario: '07:00' });
    assert.equal(previa.corpo.resumo, 'Enviar todo mês no dia 1', JSON.stringify(previa.corpo));
    assert.match(previa.corpo.proximoEnvio, /-01T10:00:00\.000Z$/);

    // Pausar tira o próximo envio; reativar calcula de novo
    const pausado = (await chamar('POST', `/relatorios/agendamentos/${a1.id}/ativo`, tokA, { ativo: false })).corpo as Ag;
    assert.equal(pausado.proximoEnvio, null);
    assert.ok(((await chamar('POST', `/relatorios/agendamentos/${a1.id}/ativo`, tokA, { ativo: true })).corpo as Ag).proximoEnvio);

    // Rotina: o vencido é enviado uma vez e o próximo envio avança
    const futuro = new Date(Date.now() + 30 * 86_400_000);
    const qtd = emailsEmConsole.length;
    assert.ok((await enviarVencidos(futuro)) >= 2);
    assert.equal(emailsEmConsole.length - qtd, 2, 'um e-mail por agendamento');
    assert.equal(await enviarVencidos(futuro), 0, 'não reenvia');
    const depois = ((await chamar('GET', '/relatorios/agendamentos', tokA)).corpo as Ag[]).find((x) => x.id === a1.id)!;
    assert.ok(new Date(depois.proximoEnvio!) > futuro, 'próximo envio depois do envio');
    const envios = (await chamar('GET', `/relatorios/agendamentos/${a1.id}/envios`, tokA)).corpo as { manual: boolean; situacao: string }[];
    assert.deepEqual(envios.map((e) => [e.manual, e.situacao]), [
      [false, 'enviado'],
      [true, 'enviado'],
    ]);

    // O usuário exclui o próprio agendamento
    assert.equal((await chamar('DELETE', `/relatorios/agendamentos/${daAna.id}`, tokAna)).status, 204);
    assert.equal(((await chamar('GET', '/relatorios/agendamentos', tokAna)).corpo as Ag[]).length, 0);
  });

  await passo('ERP: relatórios da Análise financeira (baixas, inadimplentes, categorias, centros, posição, relação, caixa, gráficos, vendedores, agendador)', async () => {
    type Rel = { titulo: string; colunas: { chave: string }[]; linhas: Record<string, string | number | null>[]; destaques: { rotulo: string; valor: number }[]; grafico?: { tipo: string; series?: { chave: string; titulo: string }[] } };
    const rel = async (chave: string, q: string, tok = tokA) => {
      const r = await chamar('GET', `/relatorios/financeiro/${chave}?${q}`, tok);
      assert.equal(r.status, 200, `${chave}: ${JSON.stringify(r.corpo)}`);
      return r.corpo as Rel;
    };
    const destaque = (r: Rel, rotulo: string) => r.destaques.find((d) => d.rotulo === rotulo)?.valor;
    const cats = (await chamar('GET', '/categorias-financeiras', tokA)).corpo as { id: string; nome: string; tipo: string; paiId: string | null }[];
    const [despA, despB] = cats.filter((c) => c.tipo === 'despesa' && c.paiId);
    const rec = cats.find((c) => c.tipo === 'receita' && c.paiId)!;
    const conta = ((await chamar('GET', '/contas-financeiras', tokA)).corpo as { id: string; padrao: boolean }[]).find((c) => c.padrao)!.id;
    const cliente = (await chamar('POST', '/pessoas', tokA, { tipoPessoa: 'juridica', nome: 'Cliente Relatórios', papeis: { cliente: true, fornecedor: false, transportadora: false } })).corpo.id;
    const centro = (await chamar('POST', '/centros-custo', tokA, { nome: 'Centro Relatórios', codigo: 'CR' })).corpo;
    const criar = async (corpo: Record<string, unknown>) => {
      const r = await chamar('POST', '/lancamentos', tokA, { contaId: conta, fornecedorId: cliente, ...corpo });
      assert.equal(r.status, 201, JSON.stringify(r.corpo));
    };
    // Receita em 3 parcelas: a 1ª recebida com juros (2) e desconto (1), a 2ª vencida e a 3ª a vencer (2030)
    await criar({
      tipo: 'receita', competencia: '2025-03-05', descricao: 'Serviço R1', valor: 300, categoriaId: rec.id, centroId: centro.id, parcelamento: 3,
      parcelas: [
        { numero: 1, vencimento: '2025-03-10', valor: 100, baixas: [{ data: '2025-03-10', valor: 100, juros: 2, desconto: 1, contaId: conta }] },
        { numero: 2, vencimento: '2025-04-10', valor: 100 },
        { numero: 3, vencimento: '2030-05-10', valor: 100 },
      ],
    });
    // Despesa rateada: 150 no centro e 50 sem centro, paga com multa de 4
    await criar({
      tipo: 'despesa', competencia: '2025-03-08', descricao: 'Despesa D1', valor: 200, rateio: true,
      rateios: [{ categoriaId: despA.id, centroId: centro.id, valor: 150 }, { categoriaId: despB.id, valor: 50 }],
      parcelas: [{ numero: 1, vencimento: '2025-03-15', valor: 200, baixas: [{ data: '2025-03-15', valor: 200, multa: 4, contaId: conta }] }],
    });
    // Receita com perda: recebeu 30 e 20 viraram perda
    await criar({
      tipo: 'receita', competencia: '2025-03-20', descricao: 'Venda R2', valor: 50, categoriaId: rec.id, centroId: centro.id,
      parcelas: [{ numero: 1, vencimento: '2025-03-25', valor: 50, perda: 20, baixas: [{ data: '2025-03-25', valor: 30, contaId: conta }] }],
    });
    const marco = 'de=2025-03-01&ate=2025-03-31';
    const marcoAbril = 'de=2025-03-01&ate=2025-04-30';

    // Recebimentos: 100 + 2 − 1 = 101 e 30
    const recs = await rel('analise-de-recebimentos', marco);
    assert.equal(recs.linhas.length, 2);
    assert.deepEqual([destaque(recs, 'Total recebido'), destaque(recs, 'Juros e multa recebidos'), destaque(recs, 'Descontos concedidos')], [131, 2, 1]);
    // Pagamentos: a baixa rateada vira duas linhas (a multa também é dividida)
    const pags = await rel('analise-de-pagamentos', marco);
    assert.deepEqual(
      pags.linhas.map((l) => [l.categoria, l.centro, l.valor, l.encargos, l.total]),
      [
        [despA.nome, 'Centro Relatórios', 150, 3, 153],
        [despB.nome, 'Sem centro de custo', 50, 1, 51],
      ],
    );
    assert.deepEqual([destaque(pags, 'Total pago'), destaque(pags, 'Pagamentos')], [204, 1]);

    // Inadimplentes: só a 2ª parcela (vencida e em aberto); a 3ª ainda vai vencer
    const inad = await rel('analise-de-inadimplentes', marcoAbril);
    assert.deepEqual(inad.linhas.map((l) => [l.pessoa, l.descricao, l.aberto, l.faixa]), [['Cliente Relatórios', 'Serviço R1 (2/3)', 100, 'Mais de 90 dias']]);
    assert.equal((await rel('analise-de-inadimplentes', '')).linhas.some((l) => l.descricao === 'Serviço R1 (3/3)'), false, 'a vencer não entra');

    // Por categorias (receitas): a vencer 100, vencido 100, baixado 130, perda 20, total 350
    const porCat = await rel('analise-por-categorias', 'de=2025-03-01&ate=2030-12-31&tipo=receita');
    const linhaRec = porCat.linhas.find((l) => l.categoria === rec.nome && l.centro === 'Centro Relatórios')!;
    assert.deepEqual([linhaRec.aVencer, linhaRec.vencido, linhaRec.baixado, linhaRec.perda, linhaRec.total], [100, 100, 130, 20, 350]);
    assert.equal(porCat.linhas.some((l) => l.tipo === 'Despesas'), false, 'só receitas');
    // Por centros (despesas de março): o rateio separa os centros
    const porCentro = await rel('analise-por-centros-de-custo', `${marco}&tipo=despesa`);
    assert.deepEqual(
      porCentro.linhas.map((l) => [l.centro, l.categoria, l.baixado, l.total]),
      [
        ['Centro Relatórios', despA.nome, 150, 150],
        ['Sem centro de custo', despB.nome, 50, 50],
      ],
    );

    // Gráficos por categoria: pela competência 150/50 (75% e 25%); pelo pagamento, com a multa, 153/51
    const gComp = await rel('grafico-de-despesas-por-categoria', marco);
    assert.deepEqual(gComp.linhas.map((l) => [l.categoria, l.valor, l.percentual]), [[despA.nome, 150, 75], [despB.nome, 50, 25]]);
    assert.equal(gComp.grafico?.tipo, 'barras');
    assert.deepEqual((await rel('grafico-de-despesas-por-categoria', `${marco}&data=pagamento`)).linhas.map((l) => l.valor), [153, 51]);
    assert.equal(destaque(await rel('grafico-de-receitas-por-categoria', marco), 'Total de receitas'), 350);
    // Receitas × despesas por vencimento: por dia no mês; por mês acima de 62 dias
    const venc = await rel('grafico-de-receitas-e-despesas-por-vencimento', marco);
    assert.equal(venc.linhas.length, 31);
    assert.deepEqual([destaque(venc, 'Receitas'), destaque(venc, 'Despesas'), destaque(venc, 'Saldo')], [150, 200, -50]);
    assert.deepEqual(venc.linhas.find((l) => l.periodo === '2025-03-15'), { periodo: '2025-03-15', receitas: 0, despesas: 200, saldo: -200 });
    assert.equal((await rel('grafico-de-receitas-e-despesas-por-vencimento', 'de=2025-01-01&ate=2025-12-31')).linhas.length, 12);
    // Saldo mensal por centro (competência): Centro Relatórios = 300 + 50 − 150 = 200; sem centro = −50
    const saldos = await rel('grafico-de-saldo-mensal-por-centro-de-custo', marcoAbril);
    assert.equal(saldos.linhas.length, 2, 'março e abril');
    const serie = saldos.grafico!.series!.find((s) => s.titulo === 'Centro Relatórios')!;
    assert.deepEqual([saldos.linhas[0][serie.chave], saldos.linhas[0].total, saldos.linhas[1].total], [200, 150, 0]);

    // Posição por cliente (todo o período): 4 parcelas
    const pos = await rel('posicao-de-contas-por-cliente-fornecedor', 'tipo=receita');
    const doCliente = pos.linhas.find((l) => l.pessoa === 'Cliente Relatórios')!;
    assert.deepEqual([doCliente.parcelas, doCliente.aVencer, doCliente.vencido, doCliente.baixado, doCliente.perda, doCliente.total], [4, 100, 100, 130, 20, 350]);
    assert.equal((await rel('posicao-de-contas-por-cliente-fornecedor', 'tipo=despesa')).linhas.find((l) => l.pessoa === 'Cliente Relatórios')?.baixado, 200);

    // Relação de contas: a situação de cada parcela
    const relacao = await rel('relacao-de-contas-a-receber-pagar', marcoAbril);
    assert.deepEqual(
      relacao.linhas.map((l) => [l.vencimento, l.tipo, l.situacao, l.aberto]),
      [
        ['2025-03-10', 'A receber', 'Recebido', 0],
        ['2025-03-15', 'A pagar', 'Pago', 0],
        ['2025-03-25', 'A receber', 'Perda', 0],
        ['2025-04-10', 'A receber', 'Vencido', 100],
      ],
    );
    assert.deepEqual([destaque(relacao, 'A receber (em aberto)'), destaque(relacao, 'Vencido a receber'), destaque(relacao, 'A pagar (em aberto)')], [100, 100, 0]);

    // Lançamentos no caixa: entram 101 e 30, sai 204 e o previsto atrasado (100)
    const caixa = await rel('relacao-de-lancamentos-no-caixa', marcoAbril);
    assert.deepEqual([destaque(caixa, 'Entradas'), destaque(caixa, 'Saídas')], [231, 204]);
    assert.ok(caixa.linhas.some((l) => l.situacao === 'Atrasado' && l.entrada === 100));
    assert.equal(destaque(await rel('relacao-de-lancamentos-no-caixa', `${marcoAbril}&situacao=realizados`), 'Entradas'), 131);

    // Lançamentos por categoria e centro (competência): receitas positivas e despesas negativas
    const lpc = await rel('relacao-de-lancamentos-por-categorias-e-centros-de-custo', marco);
    assert.equal(lpc.linhas.length, 4);
    assert.equal(lpc.linhas.reduce((s, l) => s + Number(l.valor), 0), 150);
    // Recebimentos e pagamentos detalhados: pagamento negativo; saldo = 131 − 204
    const det = await rel('relacao-detalhada-de-recebimentos-e-pagamentos', marco);
    assert.deepEqual([destaque(det, 'Recebido'), destaque(det, 'Pago'), destaque(det, 'Saldo')], [131, 204, -73]);
    const pagamento = det.linhas.find((l) => l.tipo === 'Pagamento')!;
    assert.deepEqual([pagamento.valor, pagamento.multa, pagamento.total], [-200, -4, -204]);

    // Vendedores: vendas do PDV e OS concluídas da empresa
    assert.ok(Array.isArray((await rel('situacao-financeira-por-vendedores', 'de=2026-01-01&ate=2026-12-31')).linhas));

    // Período obrigatório, data inicial maior que a final, relatório desconhecido; outra empresa não vê
    assert.equal((await chamar('GET', '/relatorios/financeiro/analise-de-pagamentos', tokA)).status, 400);
    assert.equal((await chamar('GET', '/relatorios/financeiro/analise-de-pagamentos?de=2025-03-31&ate=2025-03-01', tokA)).status, 400);
    assert.equal((await chamar('GET', `/relatorios/financeiro/nao-existe?${marco}`, tokA)).status, 404);
    assert.equal((await rel('analise-de-recebimentos', marco, tokB)).linhas.length, 0);

    // Agendador: os relatórios de tabela vão em PDF
    const ag = await chamar('POST', '/relatorios/agendamentos', tokA, {
      nome: 'Financeiro do mês',
      relatorios: [
        { relatorio: 'analise-de-recebimentos', tipoPeriodo: 'recebimento', periodo: 'mes-atual' },
        { relatorio: 'relacao-de-contas-a-receber-pagar', tipoPeriodo: 'vencimento', periodo: 'mes-atual' },
      ],
      recorrencia: { unidade: 'dia', cada: 1 },
      horario: '07:00',
      emails: ['dono@a.com'],
      mensagem: 'Seguem os relatórios.',
    });
    assert.equal(ag.status, 201, JSON.stringify(ag.corpo));
    const antes = emailsEmConsole.length;
    const envio = await chamar('POST', `/relatorios/agendamentos/${ag.corpo.id}/enviar`, tokA);
    assert.equal(envio.corpo.situacao, 'enviado', JSON.stringify(envio.corpo));
    const anexos = (emailsEmConsole[antes] as { anexos?: { nome: string; conteudo: Buffer }[] }).anexos ?? [];
    assert.equal(anexos.length, 2);
    assert.ok(anexos.every((x) => x.conteudo.subarray(0, 4).toString() === '%PDF'), 'anexos em PDF');
    assert.equal((await chamar('DELETE', `/relatorios/agendamentos/${ag.corpo.id}`, tokA)).status, 204);
  });

  await passo('ERP: relatórios de Vendas e Curva ABC (PDV + OS concluída com conta a receber, rateio do desconto, clientes, orçamentos)', async () => {
    type Rel = { linhas: Record<string, string | number | null>[]; destaques: { rotulo: string; valor: number; detalhe?: string }[]; grafico?: { tipo: string } };
    const rel = async (chave: string, q: string, tok = tokA) => {
      const r = await chamar('GET', `/relatorios/vendas/${chave}?${q}`, tok);
      assert.equal(r.status, 200, `${chave}: ${JSON.stringify(r.corpo)}`);
      return r.corpo as Rel;
    };
    const destaque = (r: Rel, rotulo: string) => r.destaques.find((d) => d.rotulo === rotulo)?.valor;
    const r2 = (v: number) => Math.round(v * 100) / 100;
    const hoje = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
    const dia = `de=${hoje}&ate=${hoje}`;
    const mes = `de=${hoje.slice(0, 7)}-01&ate=${hoje}`;
    const junho = 'de=2025-06-01&ate=2025-06-30';
    const eu = ((await chamar('GET', '/usuarios', tokA)).corpo as { id: string; nome: string; voce: boolean }[]).find((u) => u.voce)!;
    const cliente = async (nome: string) => (await chamar('POST', '/pessoas', tokA, { tipoPessoa: 'juridica', nome, papeis: { cliente: true, fornecedor: false, transportadora: false } })).corpo.id as string;
    const cli = await cliente('Cliente Vendas');
    await cliente('Cliente Sem Compra');
    const produto = async (nome: string, valor: number) => (await chamar('POST', '/produtos', tokA, { nome, valor, unidade: 'Unidade (UN)' })).corpo.id as string;
    const prodA = await produto('PRODUTO REL A', 10);
    const prodB = await produto('PRODUTO REL B', 7.5);
    assert.equal(
      (await chamar('POST', '/estoque/movimentacoes', tokA, { data: hoje, descricao: 'Estoque do teste de vendas', itens: [{ produtoId: prodA, tipo: 'entrada', quantidade: 10 }, { produtoId: prodB, tipo: 'entrada', quantidade: 10 }] })).status,
      201,
    );
    const antesMes = await rel('total-de-vendas-por-mes', mes);

    // Caixa aberto para as vendas do PDV (fecha no fim, sem diferença)
    const gaveta = ((await chamar('GET', '/caixa', tokA)).corpo as { contaId: string; valorGaveta: number; sessao: { id: string } | null }[])[0];
    const sessao = gaveta.sessao?.id ?? ((await chamar('POST', '/caixa/abrir', tokA, { contaId: gaveta.contaId, valor: gaveta.valorGaveta })).corpo as { id: string }).id;
    const dinheiro = ((await chamar('GET', '/formas-pagamento', tokA)).corpo as { id: string; meioNfe: string; nome: string }[]).find((f) => f.meioNfe === '01')!;
    const venda = (itens: { produtoId: string; nome: string; quantidade: number; valor: number }[], total: number, extra: Record<string, unknown> = {}) =>
      chamar('POST', `/caixa/sessoes/${sessao}/vendas-pdv`, tokA, { id: randomUUID(), itens, total, pagamentos: [{ formaPagamentoId: dinheiro.id, nome: dinheiro.nome, valor: total }], cliente: 'CONSUMIDOR NÃO INFORMADO', responsavel: eu.nome, ...extra });
    // Venda 1: A 2 × 10 + B 1 × 7,50 = 27,50 − 2,50 de desconto = 25,00, para o cliente, vendedor = eu
    const v1 = await venda(
      [
        { produtoId: prodA, nome: 'PRODUTO REL A', quantidade: 2, valor: 10 },
        { produtoId: prodB, nome: 'PRODUTO REL B', quantidade: 1, valor: 7.5 },
      ],
      25,
      { desconto: 2.5, clienteId: cli, cliente: 'Cliente Vendas', vendedorId: eu.id, vendedor: eu.nome },
    );
    assert.equal(v1.status, 201, JSON.stringify(v1.corpo));
    // Venda 2: A 1 × 10, sem cliente
    assert.equal((await venda([{ produtoId: prodA, nome: 'PRODUTO REL A', quantidade: 1, valor: 10 }], 10)).status, 201);

    // OS concluída em 10/06/2025 com conta a receber: serviço 120 + A 2 × 10 − 10 de desconto = 130; recebeu 100, 30 vencido
    const conta = ((await chamar('GET', '/contas-financeiras', tokA)).corpo as { id: string; padrao: boolean }[]).find((c) => c.padrao)!.id;
    const catRec = ((await chamar('GET', '/categorias-financeiras', tokA)).corpo as { id: string; tipo: string; paiId: string | null }[]).find((c) => c.tipo === 'receita' && c.paiId)!.id;
    const receita = await chamar('POST', '/lancamentos', tokA, {
      tipo: 'receita', fornecedorId: cli, competencia: '2025-06-10', descricao: 'OS do teste de vendas', valor: 130, categoriaId: catRec, contaId: conta, origem: 'ordem_servico',
      parcelas: [
        { numero: 1, vencimento: '2025-06-10', valor: 100, baixas: [{ data: '2025-06-10', valor: 100, contaId: conta }] },
        { numero: 2, vencimento: '2025-07-10', valor: 30 },
      ],
    });
    assert.equal(receita.status, 201, JSON.stringify(receita.corpo));
    const osId = randomUUID();
    const os = await chamar('PUT', `/ordens-servico/${osId}`, tokA, {
      id: osId, numero: 0, situacao: 'concluida', clienteId: cli, dataInicio: '2025-06-01', dataConclusao: '2025-06-10', receitaId: receita.corpo.id,
      servicos: [{ id: 's1', descricao: 'Alinhamento', quantidade: 1, valorUnitario: 120, responsavelId: eu.id }],
      produtos: [{ id: 'p1', produtoId: prodA, descricao: 'PRODUTO REL A', quantidade: 2, valorUnitario: 10, responsavelId: eu.id }],
      desconto: 10, descontoTipo: 'valor',
    });
    assert.equal(os.status, 200, JSON.stringify(os.corpo));
    // Orçamentos de junho: um aberto já vencido (validade 12/06/2025) e um aprovado
    const orcamento = (situacao: string, valor: number) => {
      const id = randomUUID();
      return chamar('PUT', `/orcamentos-servico/${id}`, tokA, { id, numero: 0, situacao, clienteId: cli, dataInicio: '2025-06-05', dataPrevista: '2025-06-12', servicos: [{ id: 'x', descricao: 'Revisão', quantidade: 1, valorUnitario: valor }], produtos: [] });
    };
    assert.equal((await orcamento('aberto', 150)).status, 200);
    assert.equal((await orcamento('aprovado', 200)).status, 200);

    // Total por mês: as duas vendas de hoje entram no mês (35 a mais, 2 vendas)
    const depoisMes = await rel('total-de-vendas-por-mes', mes);
    assert.equal(r2(destaque(depoisMes, 'Valor líquido')! - destaque(antesMes, 'Valor líquido')!), 35);
    assert.equal(destaque(depoisMes, 'Vendas')! - destaque(antesMes, 'Vendas')!, 2);
    const junhoMes = await rel('total-de-vendas-por-mes', junho);
    assert.deepEqual([destaque(junhoMes, 'Vendas'), destaque(junhoMes, 'Valor bruto'), destaque(junhoMes, 'Descontos'), destaque(junhoMes, 'Valor líquido')], [1, 140, 10, 130]);
    assert.equal(junhoMes.grafico?.tipo, 'colunas');

    // Relação das vendas: a do cliente com vendedor e valores; a OS com o responsável dos itens
    const doCliente = (await rel('relacao-detalhada-das-vendas', `${dia}&origem=pdv`)).linhas.filter((l) => l.cliente === 'Cliente Vendas');
    assert.deepEqual(doCliente.map((l) => [l.origem, l.vendedor, l.bruto, l.desconto, l.liquido]), [['PDV', eu.nome, 27.5, 2.5, 25]]);
    assert.deepEqual((await rel('relacao-detalhada-das-vendas', `${junho}&origem=os`)).linhas.map((l) => [l.cliente, l.vendedor, l.bruto, l.desconto, l.liquido]), [['Cliente Vendas', eu.nome, 140, 10, 130]]);
    assert.equal((await rel('relacao-detalhada-das-vendas', `${junho}&origem=pdv`)).linhas.length, 0, 'só PDV: a OS não entra');

    // Produtos vendidos hoje: o desconto da venda 1 rateado (A 1,82 e B 0,68)
    const prods = (await rel('relacao-detalhada-de-produtos-vendidos', dia)).linhas.filter((l) => String(l.produto).startsWith('PRODUTO REL'));
    assert.deepEqual(
      prods.map((l) => [l.produto, l.quantidade, l.bruto, l.desconto, l.liquido]).sort(),
      [
        ['PRODUTO REL A', 1, 10, 0, 10],
        ['PRODUTO REL A', 2, 20, 1.82, 18.18],
        ['PRODUTO REL B', 1, 7.5, 0.68, 6.82],
      ].sort(),
    );
    // Serviços prestados (junho): o desconto da OS rateado entre serviço e produto (120 de 140)
    assert.deepEqual((await rel('relacao-detalhada-de-servicos-prestados', junho)).linhas.map((l) => [l.servico, l.responsavel, l.bruto, l.desconto, l.liquido]), [['Alinhamento', eu.nome, 120, 8.57, 111.43]]);

    // Por cliente e por vendedor
    const porCliente = (await rel('analise-das-vendas-por-cliente', dia)).linhas.filter((l) => l.cliente === 'Cliente Vendas');
    assert.deepEqual(porCliente.map((l) => [l.item, l.tipo, l.quantidade, l.liquido]), [['PRODUTO REL A', 'Produto', 2, 18.18], ['PRODUTO REL B', 'Produto', 1, 6.82]]);
    const porVendedor = (await rel('analise-das-vendas-por-vendedor', junho)).linhas;
    assert.deepEqual(porVendedor.map((l) => [l.vendedor, l.item, l.tipo, l.medio, l.liquido]), [[eu.nome, 'Alinhamento', 'Serviço', 120, 111.43], [eu.nome, 'PRODUTO REL A', 'Produto', 10, 18.57]]);

    // Maiores clientes (hoje): o cliente da venda 1; a venda sem cliente não entra
    const maiores = await rel('grafico-de-maiores-clientes', dia);
    assert.deepEqual(maiores.linhas.filter((l) => l.cliente === 'Cliente Vendas').map((l) => [l.vendas, l.produtos, l.servicos, l.liquido, l.ticket]), [[1, 25, 0, 25, 25]]);
    assert.equal(maiores.grafico?.tipo, 'barras');

    // Clientes sem vendas: última compra hoje (PDV), 2 vendas (PDV + OS) e 155 no total; o outro nunca comprou
    const semVendas = await rel('clientes-sem-vendas-ha-mais-tempo', '');
    assert.deepEqual(semVendas.linhas.filter((l) => l.cliente === 'Cliente Vendas').map((l) => [l.ultima, l.dias, l.vendas, l.total]), [[hoje, 0, 2, 155]]);
    assert.deepEqual(semVendas.linhas.filter((l) => l.cliente === 'Cliente Sem Compra').map((l) => [l.ultima, l.faixa]), [[null, 'Nunca comprou']]);
    assert.equal(semVendas.linhas.some((l) => l.cliente === 'CONSUMIDOR NÃO INFORMADO'), false, 'sem o consumidor padrão');
    const clientes = await rel('relacao-de-clientes', '');
    assert.ok(clientes.linhas.some((l) => l.cliente === 'Cliente Vendas' && l.situacao === 'Ativo'));
    assert.equal((await rel('relacao-de-clientes', '', tokB)).linhas.some((l) => l.cliente === 'Cliente Vendas'), false, 'outra empresa não vê');

    // Orçamentos de junho: um vencido (aberto com validade passada) e um aprovado; conversão de 50%
    const orc = await rel('situacao-dos-orcamentos', junho);
    assert.deepEqual(orc.linhas.map((l) => [l.situacao, l.liquido]).sort(), [['Aprovado', 200], ['Vencido', 150]].sort());
    assert.deepEqual([destaque(orc, 'Em aberto'), destaque(orc, 'Aprovados e convertidos'), destaque(orc, 'Conversão')], [150, 200, 50]);

    // Situação por cliente e serviço: a parte do serviço (111,43 de 130) no recebido (100) e no vencido (30)
    assert.deepEqual((await rel('situacao-financeira-por-cliente-e-servico', junho)).linhas.map((l) => [l.cliente, l.servico, l.valor, l.recebido, l.aVencer, l.vencido]), [
      ['Cliente Vendas', 'Alinhamento', 111.43, 85.72, 0, 25.71],
    ]);

    // Curva ABC (junho, só a OS): o produto A é o único (classe A, 100%); por quantidade também
    const abc = await rel('curva-abc', junho);
    assert.deepEqual(abc.linhas.map((l) => [l.posicao, l.classe, l.produto, l.quantidade, l.valor, l.acumulado]), [[1, 'A', 'PRODUTO REL A', 2, 18.57, 100]]);
    assert.equal(abc.destaques.find((d) => d.rotulo === 'Classe A')?.detalhe, 'R$ 18,57 · 100,00% do valor');
    // Hoje (PDV): A (28,18) vem antes de B (6,82) e o acumulado termina em 100%
    const abcHoje = (await rel('curva-abc', `${dia}&origem=pdv`)).linhas;
    const posicao = (nome: string) => abcHoje.find((l) => l.produto === nome)!.posicao as number;
    assert.ok(posicao('PRODUTO REL A') < posicao('PRODUTO REL B'));
    assert.equal(abcHoje.find((l) => l.produto === 'PRODUTO REL A')!.valor, 28.18);
    assert.equal(abcHoje.at(-1)!.acumulado, 100);
    assert.equal((await rel('curva-abc', `${dia}&origem=pdv&criterio=quantidade`)).linhas.find((l) => l.produto === 'PRODUTO REL A')!.quantidade, 3);

    // Período obrigatório e relatório desconhecido; agendador: Vendas também vai em PDF
    assert.equal((await chamar('GET', '/relatorios/vendas/total-de-vendas-por-mes', tokA)).status, 400);
    assert.equal((await chamar('GET', `/relatorios/vendas/nao-existe?${dia}`, tokA)).status, 404);
    const ag = await chamar('POST', '/relatorios/agendamentos', tokA, {
      nome: 'Vendas do mês',
      relatorios: [
        { relatorio: 'curva-abc', tipoPeriodo: 'venda', periodo: 'mes-atual' },
        { relatorio: 'situacao-dos-orcamentos', tipoPeriodo: 'orcamento', periodo: 'mes-atual' },
      ],
      recorrencia: { unidade: 'dia', cada: 1 },
      horario: '07:00',
      emails: ['dono@a.com'],
      mensagem: 'Seguem os relatórios de vendas.',
    });
    assert.equal(ag.status, 201, JSON.stringify(ag.corpo));
    const antes = emailsEmConsole.length;
    assert.equal((await chamar('POST', `/relatorios/agendamentos/${ag.corpo.id}/enviar`, tokA)).corpo.situacao, 'enviado');
    const anexos = (emailsEmConsole[antes] as { anexos?: { conteudo: Buffer }[] }).anexos ?? [];
    assert.ok(anexos.length === 2 && anexos.every((x) => x.conteudo.subarray(0, 4).toString() === '%PDF'), 'dois PDFs');
    await chamar('DELETE', `/relatorios/agendamentos/${ag.corpo.id}`, tokA);

    // Fecha o caixa aberto para o teste (conferido = o que o sistema calcula)
    if (!gaveta.sessao) {
      const s = (await chamar('GET', `/caixa/sessoes/${sessao}`, tokA)).corpo as { sistema: number };
      assert.equal((await chamar('POST', `/caixa/sessoes/${sessao}/fechar`, tokA, { conferido: s.sistema })).status, 200);
    }
  });

  await passo('ERP: dashboard (os números batem com os relatórios; período anterior; saldo do dia; isolamento)', async () => {
    type Painel = {
      anterior: { de: string; ate: string };
      faturamento: { total: number; vendas: number; serie: { data: string; valor: number | null; anterior: number }[] };
      recebido: { total: number; serie: { valor: number | null }[] };
      pago: { total: number };
      origens: { mes: string; pdv: number; os: number }[];
      mensal: { mes: string; atual: number | null; anterior: number; parcial: { ate: string; anterior: number } | null }[];
      saldo: { total: number; contas: { saldo: number }[]; serie: { data: string; saldo: number | null }[] };
      produtos: { nome: string; valor: number }[];
      clientes: { nome: string; valor: number }[];
      ultimasVendas: { origem: string; valor: number }[];
      vencimentos: { receber: { vencido: number; quantidadeVencidas: number } };
    };
    const painel = async (q: string, tok = tokA) => {
      const r = await chamar('GET', `/dashboard?${q}`, tok);
      assert.equal(r.status, 200, JSON.stringify(r.corpo));
      return r.corpo as Painel;
    };
    const destaque = async (modulo: string, chave: string, q: string, rotulo: string) =>
      ((await chamar('GET', `/relatorios/${modulo}/${chave}?${q}`, tokA)).corpo as { destaques: { rotulo: string; valor: number }[] }).destaques.find((d) => d.rotulo === rotulo)?.valor ?? 0;
    const hoje = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
    const r2 = (v: number) => Math.round(v * 100) / 100;

    // Junho de 2025 (a OS de 130 do teste de vendas): mesmos valores dos relatórios; anterior = maio inteiro
    const junho = 'de=2025-06-01&ate=2025-06-30';
    const p = await painel(junho);
    assert.deepEqual(p.anterior, { de: '2025-05-01', ate: '2025-05-31' });
    assert.equal(p.faturamento.total, await destaque('vendas', 'total-de-vendas-por-mes', junho, 'Valor líquido'));
    assert.equal(p.faturamento.vendas, await destaque('vendas', 'total-de-vendas-por-mes', junho, 'Vendas'));
    assert.equal(p.recebido.total, await destaque('financeiro', 'relacao-detalhada-de-recebimentos-e-pagamentos', junho, 'Recebido'));
    assert.equal(p.pago.total, await destaque('financeiro', 'relacao-detalhada-de-recebimentos-e-pagamentos', junho, 'Pago'));
    // Série acumulada: 30 dias, o último dia = o total; junho todo no passado, sem dia vazio
    assert.equal(p.faturamento.serie.length, 30);
    assert.equal(p.faturamento.serie.at(-1)!.valor, p.faturamento.total);
    assert.equal(p.recebido.serie.at(-1)!.valor, p.recebido.total);
    // Seis meses terminando em junho; a OS (130) cai em junho, do lado das OS; 12 meses no faturamento mensal
    assert.deepEqual(p.origens.map((o) => o.mes), ['2025-01', '2025-02', '2025-03', '2025-04', '2025-05', '2025-06']);
    assert.ok(p.origens.at(-1)!.os >= 130);
    assert.equal(r2(p.origens.at(-1)!.os + p.origens.at(-1)!.pdv), p.faturamento.total);
    assert.equal(p.mensal.length, 12);
    assert.equal(p.mensal.at(-1)!.atual, p.faturamento.total);
    assert.ok(p.mensal.every((m) => m.parcial === null), 'meses todos no passado: nenhum em andamento');
    assert.ok(p.produtos.some((x) => x.nome === 'Alinhamento' && x.valor > 0));
    assert.ok(p.clientes.some((c) => c.nome === 'Cliente Vendas'));
    // A 2ª parcela da OS (30, venceu em 10/07/2025) está vencida
    assert.ok(p.vencimentos.receber.vencido >= 30 && p.vencimentos.receber.quantidadeVencidas >= 1);

    // Período de dias soltos: o anterior são os dias logo antes
    assert.deepEqual((await painel('de=2025-03-10&ate=2025-03-19')).anterior, { de: '2025-02-28', ate: '2025-03-09' });

    // Mês atual até hoje: o saldo de hoje na série = o saldo das contas; dias futuros sem valor; as vendas de hoje aparecem
    const mesAtual = `de=${hoje.slice(0, 7)}-01&ate=${hoje}`;
    const atual = await painel(mesAtual);
    assert.equal(atual.saldo.serie.at(-1)!.saldo, atual.saldo.total);
    assert.equal(atual.saldo.total, r2(atual.saldo.contas.reduce((s, c) => s + c.saldo, 0)));
    assert.ok(atual.saldo.contas.every((c, i, l) => i === 0 || Math.abs(l[i - 1].saldo) >= Math.abs(c.saldo)), 'contas pelo tamanho do saldo (a negativa não some)');
    assert.equal(atual.faturamento.total, await destaque('vendas', 'total-de-vendas-por-mes', mesAtual, 'Valor líquido'));
    // Mês em andamento no faturamento mensal: comparado com o mesmo mês do ano anterior até o mesmo dia
    const emAndamento = atual.mensal.at(-1)!;
    assert.equal(emAndamento.atual, atual.faturamento.total);
    assert.equal(emAndamento.parcial?.ate, hoje);
    assert.ok(emAndamento.parcial!.anterior <= emAndamento.anterior + 0.001);
    assert.ok(atual.mensal.slice(0, -1).every((m) => m.parcial === null));
    // Período no mês que vem: o mês futuro fica sem valor; o de hoje continua em andamento
    const proximo = new Date(Date.UTC(+hoje.slice(0, 4), +hoje.slice(5, 7), 1)).toISOString().slice(0, 10);
    const futuro = await painel(`de=${proximo}&ate=${proximo}`);
    assert.equal(futuro.mensal.at(-1)!.atual, null, 'mês futuro sem valor');
    assert.equal(futuro.mensal.at(-2)!.parcial?.ate, hoje);
    assert.ok(atual.ultimasVendas.length > 0);
    const fimDoMes = `${hoje.slice(0, 7)}-${String(new Date(Date.UTC(+hoje.slice(0, 4), +hoje.slice(5, 7), 0)).getUTCDate()).padStart(2, '0')}`;
    if (fimDoMes > hoje) assert.equal((await painel(`de=${hoje.slice(0, 7)}-01&ate=${fimDoMes}`)).faturamento.serie.at(-1)!.valor, null, 'dia futuro sem valor');

    // Outra empresa não vê nada; período inválido
    const b = await painel(junho, tokB);
    assert.deepEqual([b.faturamento.total, b.clientes.length, b.produtos.length], [0, 0, 0]);
    assert.equal((await chamar('GET', '/dashboard?de=2025-06-30&ate=2025-06-01', tokA)).status, 400);
    assert.equal((await chamar('GET', '/dashboard?de=2024-01-01&ate=2025-06-30', tokA)).status, 400);
    assert.equal((await chamar('GET', '/dashboard', tokA)).status, 400);
  });

  await passo('ERP: relatórios de Compras (só compras, desconto e frete rateados, finalidade pela natureza) e visão de caixa no agendador', async () => {
    type Rel = { linhas: Record<string, string | number | null>[]; destaques: { rotulo: string; valor: number }[]; grafico?: { tipo: string; linhas?: Record<string, string | number>[] } };
    const rel = async (chave: string, q: string, tok = tokA) => {
      const r = await chamar('GET', `/relatorios/compras/${chave}?${q}`, tok);
      assert.equal(r.status, 200, `${chave}: ${JSON.stringify(r.corpo)}`);
      return r.corpo as Rel;
    };
    const destaque = (r: Rel, rotulo: string) => r.destaques.find((d) => d.rotulo === rotulo)?.valor;
    const fornecedor = (await chamar('POST', '/pessoas', tokA, { tipoPessoa: 'juridica', nome: 'Fornecedor Compras', papeis: { cliente: false, fornecedor: true, transportadora: false } })).corpo.id as string;
    const produto = async (nome: string) => (await chamar('POST', '/produtos', tokA, { nome, valor: 10, unidade: 'Unidade (UN)' })).corpo.id as string;
    const insumoX = await produto('INSUMO REL X');
    const insumoY = await produto('INSUMO REL Y');
    const cat = ((await chamar('GET', '/categorias-financeiras', tokA)).corpo as { id: string; nome: string; tipo: string; paiId: string | null }[]).find((c) => c.tipo === 'despesa' && c.paiId)!;
    const compra = async (extra: Record<string, unknown>) => {
      const id = randomUUID();
      const r = await chamar('PUT', `/compras/${id}`, tokA, { id, numero: 0, movimento: 'compra', fornecedorId: fornecedor, fornecedorNome: 'Fornecedor Compras', categoriaId: cat.id, desconto: 0, descontoTipo: 'valor', frete: 0, seguro: 0, impostos: 0, outros: 0, ...extra });
      assert.equal(r.status, 200, JSON.stringify(r.corpo));
    };
    // Julho: X 10 × 5 (revenda) + Y 2 × 25 (uso e consumo) = 100 − 10 de desconto + 6 de frete + 4 de impostos = 100
    await compra({
      dataCompra: '2025-07-10', nf: '123', total: 100, desconto: 10, frete: 6, impostos: 4,
      itens: [
        { id: 'a', produtoId: insumoX, nome: 'INSUMO REL X', quantidade: 10, valorUnitario: 5, finalidade: 'revenda' },
        { id: 'b', produtoId: insumoY, nome: 'INSUMO REL Y', quantidade: 2, valorUnitario: 25, finalidade: 'uso-consumo' },
      ],
    });
    // Agosto: X 4 × 5 = 20 − 10% = 18; item sem finalidade numa compra para industrialização = matéria-prima
    await compra({ dataCompra: '2025-08-05', total: 18, desconto: 10, descontoTipo: 'percentual', natureza: 'industrializacao', itens: [{ id: 'c', produtoId: insumoX, nome: 'INSUMO REL X', quantidade: 4, valorUnitario: 5 }] });
    // Cotação não entra
    await compra({ movimento: 'cotacao', dataCompra: '2025-07-15', total: 999, itens: [{ id: 'd', produtoId: insumoX, nome: 'INSUMO REL X', quantidade: 1, valorUnitario: 999 }] });
    const periodo = 'de=2025-07-01&ate=2025-08-31';

    const relacao = await rel('relacao-detalhada-das-compras', periodo);
    assert.deepEqual(
      relacao.linhas.map((l) => [l.data, l.nf, l.fornecedor, l.categoria, l.itens, l.quantidade, l.bruto, l.desconto, l.adicionais, l.liquido]),
      [
        ['2025-07-10', '123', 'Fornecedor Compras', cat.nome, 2, 12, 100, 10, 10, 100],
        ['2025-08-05', '', 'Fornecedor Compras', cat.nome, 1, 4, 20, 2, 0, 18],
      ],
    );
    // Itens: desconto e frete e outros rateados pelo valor (50/50 em julho); a finalidade
    const itens = await rel('relacao-detalhada-dos-produtos-comprados', periodo);
    assert.deepEqual(
      itens.linhas.map((l) => [l.produto, l.finalidade, l.quantidade, l.unitario, l.bruto, l.desconto, l.adicionais, l.liquido]),
      [
        ['INSUMO REL X', 'Revenda', 10, 5, 50, 5, 5, 50],
        ['INSUMO REL Y', 'Uso e consumo', 2, 25, 50, 5, 5, 50],
        ['INSUMO REL X', 'Matéria-prima', 4, 5, 20, 2, 0, 18],
      ],
    );
    assert.equal(destaque(itens, 'Quantidade comprada'), 16);
    // Por mês: julho e agosto
    const porMes = await rel('grafico-de-compras-por-mes', periodo);
    assert.deepEqual(porMes.linhas.map((l) => [l.mes, l.compras, l.bruto, l.desconto, l.adicionais, l.liquido]), [['2025-07', 1, 100, 10, 10, 100], ['2025-08', 1, 20, 2, 0, 18]]);
    assert.deepEqual([destaque(porMes, 'Compras'), destaque(porMes, 'Valor líquido')], [2, 118]);
    // Por categoria e produto: X em revenda e em matéria-prima separados; o gráfico tem as linhas dos meses
    const porCat = await rel('compras-por-categoria-financeira-e-produto', periodo);
    assert.deepEqual(
      porCat.linhas.map((l) => [l.categoria, l.produto, l.finalidade, l.quantidade, l.bruto]),
      [
        [cat.nome, 'INSUMO REL X', 'Revenda', 10, 50],
        [cat.nome, 'INSUMO REL Y', 'Uso e consumo', 2, 50],
        [cat.nome, 'INSUMO REL X', 'Matéria-prima', 4, 20],
      ],
    );
    assert.deepEqual(porCat.grafico?.linhas?.map((l) => [l.mes, l.bruto]), [['2025-07', 100], ['2025-08', 20]]);
    assert.equal((await rel('relacao-detalhada-das-compras', periodo, tokB)).linhas.length, 0, 'outra empresa não vê');
    assert.equal((await chamar('GET', '/relatorios/compras/relacao-detalhada-das-compras', tokA)).status, 400, 'período obrigatório');

    // Agendador: Compras e visão de caixa (DRE pela data do pagamento) em PDF
    const chaves = ((await chamar('GET', '/relatorios/agendaveis', tokA)).corpo as { relatorios: { chave: string }[] }).relatorios.map((r) => r.chave);
    assert.ok(['caixa-gerencial', 'caixa-analise', 'caixa-centros', 'relacao-detalhada-das-compras'].every((k) => chaves.includes(k)));
    const ag = await chamar('POST', '/relatorios/agendamentos', tokA, {
      nome: 'Compras e caixa',
      relatorios: [
        { relatorio: 'relacao-detalhada-das-compras', tipoPeriodo: 'compra', periodo: 'mes-atual' },
        { relatorio: 'caixa-gerencial', tipoPeriodo: 'pagamento', periodo: 'mes-atual' },
        { relatorio: 'caixa-analise', tipoPeriodo: 'pagamento', periodo: 'mes-atual' },
        { relatorio: 'caixa-centros', tipoPeriodo: 'pagamento', periodo: 'mes-atual' },
      ],
      recorrencia: { unidade: 'dia', cada: 1 },
      horario: '07:00',
      emails: ['dono@a.com'],
      mensagem: 'Seguem os relatórios.',
    });
    assert.equal(ag.status, 201, JSON.stringify(ag.corpo));
    const antes = emailsEmConsole.length;
    const envio = await chamar('POST', `/relatorios/agendamentos/${ag.corpo.id}/enviar`, tokA);
    assert.equal(envio.corpo.situacao, 'enviado', JSON.stringify(envio.corpo));
    const anexos = (emailsEmConsole[antes] as { anexos?: { nome: string; conteudo: Buffer }[] }).anexos ?? [];
    assert.equal(anexos.length, 4);
    assert.ok(anexos.every((x) => x.conteudo.subarray(0, 4).toString() === '%PDF'), 'PDFs');
    await chamar('DELETE', `/relatorios/agendamentos/${ag.corpo.id}`, tokA);
  });

  await passo('ERP: posição de estoque (saldo de hoje, mínimo/máximo, situação, valor pelo custo médio; variação por linha; kit e sem controle fora)', async () => {
    type Rel = { linhas: Record<string, string | number | null>[]; destaques: { rotulo: string; valor: number }[]; grafico?: { tipo: string; linhas?: Record<string, string | number>[] } };
    const rel = async (tok = tokA) => {
      const r = await chamar('GET', '/relatorios/estoque/posicao-de-estoque', tok);
      assert.equal(r.status, 200, JSON.stringify(r.corpo));
      return r.corpo as Rel;
    };
    const produto = async (corpo: Record<string, unknown>) => {
      const r = await chamar('POST', '/produtos', tokA, { unidade: 'Unidade (UN)', ...corpo });
      assert.equal(r.status, 201, JSON.stringify(r.corpo));
      return r.corpo as { id: string; grade?: { id: string; combinacao: string[] }[] };
    };
    const abaixo = await produto({ nome: 'POS ABAIXO', valor: 15, estoqueMinimo: 5, estoqueMaximo: 20 });
    const acima = await produto({ nome: 'POS ACIMA', valor: 4, estoqueMaximo: 10 });
    await produto({ nome: 'POS ZERADO', valor: 9 });
    const negativo = await produto({ nome: 'POS NEGATIVO', valor: 7 });
    await produto({ nome: 'POS SEM CONTROLE', valor: 5, controlaEstoque: false });
    const inativo = await produto({ nome: 'POS INATIVO', valor: 3 });
    const volt = (await chamar('POST', '/estoque/variacoes', tokA, { descricao: 'Voltagem POS', opcoes: [{ nome: '110V' }, { nome: '220V' }] })).corpo as { id: string; opcoes: { id: string; nome: string }[] };
    const opcao = (nome: string) => volt.opcoes.find((o) => o.nome === nome)!.id;
    const variacao = await produto({
      nome: 'POS VARIACAO', formato: 'variacao', valor: 50,
      variacoes: [{ variacaoId: volt.id, opcoes: [opcao('110V'), opcao('220V')] }],
      grade: [{ combinacao: [opcao('110V')], valor: 50, estoque: 0 }, { combinacao: [opcao('220V')], valor: 55, estoque: 0 }],
    });
    const linha110 = variacao.grade!.find((g) => g.combinacao[0] === opcao('110V'))!.id;
    // Saldos pela movimentação e custo médio direto no banco (o que a compra faria)
    const saldos = await chamar('POST', '/estoque/movimentacoes', tokA, {
      data: '2026-11-01',
      descricao: 'Posição',
      itens: [
        { produtoId: abaixo.id, tipo: 'entrada', quantidade: 3 },
        { produtoId: acima.id, tipo: 'entrada', quantidade: 15 },
        { produtoId: negativo.id, tipo: 'saida', quantidade: 2 },
        { produtoId: inativo.id, tipo: 'entrada', quantidade: 4 },
        { produtoId: variacao.id, gradeId: linha110, tipo: 'entrada', quantidade: 4 },
      ],
    });
    assert.equal(saldos.status, 201, JSON.stringify(saldos.corpo));
    for (const [id, custo] of [[abaixo.id, 10], [acima.id, 2], [negativo.id, 5], [inativo.id, 1]] as const)
      await pool.query('update estoque_produtos set custo_medio = $2 where id = $1', [id, custo]);
    await pool.query('update estoque_produto_grade set custo_medio = 20 where id = $1', [linha110]);
    assert.equal((await chamar('POST', '/produtos/ativo', tokA, { ids: [inativo.id], ativo: false })).status, 204);

    const r = await rel();
    const minhas = r.linhas.filter((l) => String(l.produto).startsWith('POS '));
    assert.deepEqual(
      minhas.map((l) => [l.produto, l.unidade, l.estoque, l.minimo, l.maximo, l.situacao, l.custo, l.valorCusto, l.valorVenda]),
      [
        ['POS ABAIXO', 'UN', 3, 5, 20, 'Abaixo do mínimo', 10, 30, 45],
        ['POS ACIMA', 'UN', 15, null, 10, 'Acima do máximo', 2, 30, 60],
        ['POS INATIVO (inativo)', 'UN', 4, null, null, 'Normal', 1, 4, 12],
        ['POS NEGATIVO', 'UN', -2, null, null, 'Negativo', 5, 0, 0],
        ['POS VARIACAO - 110V', 'UN', 4, null, null, 'Normal', 20, 80, 200],
        ['POS VARIACAO - 220V', 'UN', 0, null, null, 'Sem estoque', null, 0, 0],
        ['POS ZERADO', 'UN', 0, null, null, 'Sem estoque', null, 0, 0],
      ],
      'sem controle de estoque fica de fora; negativo não vale nada',
    );
    assert.ok(r.destaques.find((d) => d.rotulo === 'Abaixo do mínimo')!.valor >= 1);
    assert.equal(r.grafico?.tipo, 'barras');
    assert.ok((r.grafico?.linhas ?? []).every((l) => Number(l.valorCusto) > 0), 'gráfico por categoria só com valor');
    // Produto sem saldo e inativo some; outra empresa não vê
    assert.equal((await chamar('POST', '/produtos/ativo', tokA, { ids: [inativo.id], ativo: true })).status, 204);
    assert.equal((await rel(tokB)).linhas.some((l) => String(l.produto).startsWith('POS ')), false);
    assert.equal((await chamar('GET', '/relatorios/estoque/nao-existe', tokA)).status, 404);
  });

  await passo('ERP: custo do item vendido (gravado na venda do PDV e na OS concluída; kit e ficha técnica; CMV, lucro e margem)', async () => {
    type Rel = { linhas: Record<string, string | number | null>[]; destaques: { rotulo: string; valor: number; detalhe?: string }[] };
    const rel = async (chave: string, q: string) => {
      const r = await chamar('GET', `/relatorios/vendas/${chave}?${q}`, tokA);
      assert.equal(r.status, 200, `${chave}: ${JSON.stringify(r.corpo)}`);
      return r.corpo as Rel;
    };
    const hoje = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
    const dia = `de=${hoje}&ate=${hoje}`;
    const eu = ((await chamar('GET', '/usuarios', tokA)).corpo as { id: string; nome: string; voce: boolean }[]).find((u) => u.voce)!;
    const produto = async (corpo: Record<string, unknown>) => {
      const r = await chamar('POST', '/produtos', tokA, { unidade: 'Unidade (UN)', ...corpo });
      assert.equal(r.status, 201, JSON.stringify(r.corpo));
      return r.corpo.id as string;
    };
    const insumo = await produto({ nome: 'CUSTO INSUMO', valor: 10 });
    const peca = await produto({ nome: 'CUSTO PECA', valor: 50 });
    const kit = await produto({ nome: 'CUSTO KIT', formato: 'kit', valor: 80, kit: [{ produtoId: peca, quantidade: 1, valorUnitario: 50 }, { produtoId: insumo, quantidade: 2, valorUnitario: 10 }] });
    // Lanche sem controle de estoque: consome a ficha (1 insumo rende 2 lanches)
    const lanche = await produto({ nome: 'CUSTO LANCHE', valor: 20, controlaEstoque: false, fichaTecnica: { rendimento: 2, nos: [{ id: 'i', tipo: 'insumo', produtoId: insumo, quantidade: 1 }] } });
    // Custo médio direto no banco (o que a compra faria) e, quando pedido, saldo por uma movimentação de entrada
    const custo = async (id: string, custoMedio: number, estoque = 0) => {
      if (estoque) assert.equal((await chamar('POST', '/estoque/movimentacoes', tokA, { data: hoje, itens: [{ produtoId: id, tipo: 'entrada', quantidade: estoque }] })).status, 201);
      await pool.query('update estoque_produtos set custo_medio = $2 where id = $1', [id, custoMedio]);
    };
    await custo(insumo, 4, 50);
    await custo(peca, 30, 10);

    // Venda no PDV: peça 50 + kit 80 + 2 lanches 40 = 170
    const gaveta = ((await chamar('GET', '/caixa', tokA)).corpo as { contaId: string; valorGaveta: number; sessao: { id: string } | null }[])[0];
    const sessao = gaveta.sessao?.id ?? ((await chamar('POST', '/caixa/abrir', tokA, { contaId: gaveta.contaId, valor: gaveta.valorGaveta })).corpo as { id: string }).id;
    const dinheiro = ((await chamar('GET', '/formas-pagamento', tokA)).corpo as { id: string; meioNfe: string; nome: string }[]).find((f) => f.meioNfe === '01')!;
    const vendaId = randomUUID();
    const venda = await chamar('POST', `/caixa/sessoes/${sessao}/vendas-pdv`, tokA, {
      id: vendaId,
      itens: [
        { produtoId: peca, nome: 'CUSTO PECA', quantidade: 1, valor: 50 },
        { produtoId: kit, nome: 'CUSTO KIT', quantidade: 1, valor: 80 },
        { produtoId: lanche, nome: 'CUSTO LANCHE', quantidade: 2, valor: 20 },
      ],
      total: 170,
      pagamentos: [{ formaPagamentoId: dinheiro.id, nome: dinheiro.nome, valor: 170 }],
      cliente: 'CONSUMIDOR NÃO INFORMADO',
      responsavel: eu.nome,
    });
    assert.equal(venda.status, 201, JSON.stringify(venda.corpo));
    // Custo gravado em cada item: peça 30; kit = peça 30 + 2 insumos de 4 = 38; lanche = meio insumo = 2
    const gravada = (await chamar('GET', `/caixa/vendas-pdv/${vendaId}`, tokA)).corpo as { itens: { nome: string; custo: number }[] };
    assert.deepEqual(gravada.itens.map((i) => [i.nome, i.custo]), [['CUSTO PECA', 30], ['CUSTO KIT', 38], ['CUSTO LANCHE', 2]]);

    // A peça fica mais cara depois: a venda continua com o custo da hora (30)
    await custo(peca, 99);
    const cmv = await rel('analise-do-custo-da-mercadoria-vendida-cmv', `${dia}&origem=pdv`);
    const linha = (nome: string) => cmv.linhas.find((l) => l.produto === nome)!;
    assert.deepEqual([linha('CUSTO PECA').custoTotal, linha('CUSTO PECA').lucro, linha('CUSTO PECA').margem], [30, 20, 40]);
    assert.deepEqual([linha('CUSTO KIT').custoTotal, linha('CUSTO LANCHE').quantidade, linha('CUSTO LANCHE').custoMedio, linha('CUSTO LANCHE').custoTotal], [38, 2, 2, 4]);

    // Venda antiga (sem custo gravado): usa o custo de hoje e avisa (simulado tirando o custo do kit, sem o gatilho)
    await pool.query('alter table vendas_pdv disable trigger vendas_pdv_custos');
    await pool.query(`update vendas_pdv set dados = jsonb_set(dados, '{itens,1}', (dados->'itens'->1) - 'custo') where id = $1`, [vendaId]);
    await pool.query('alter table vendas_pdv enable trigger vendas_pdv_custos');
    const antiga = await rel('analise-do-custo-da-mercadoria-vendida-cmv', `${dia}&origem=pdv`);
    assert.equal(antiga.linhas.find((l) => l.produto === 'CUSTO KIT')!.custoTotal, 107, 'custo de hoje: peça 99 + 2 insumos de 4');
    assert.match(antiga.destaques.find((d) => d.rotulo === 'Custo da mercadoria vendida')!.detalhe ?? '', /1 item vendido antes de gravar o custo/);

    // OS concluída: produto pelo custo de hoje (99) e serviço pelo custo do cadastro (25); editada concluída, mantém
    const servico = (await chamar('POST', '/servicos', tokA, { descricao: 'CUSTO SERVICO', valor: 100, custo: 25 })).corpo.id as string;
    const conta = ((await chamar('GET', '/contas-financeiras', tokA)).corpo as { id: string; padrao: boolean }[]).find((c) => c.padrao)!.id;
    const catRec = ((await chamar('GET', '/categorias-financeiras', tokA)).corpo as { id: string; tipo: string; paiId: string | null }[]).find((c) => c.tipo === 'receita' && c.paiId)!.id;
    const receita = (await chamar('POST', '/lancamentos', tokA, { tipo: 'receita', competencia: hoje, descricao: 'OS custo', valor: 150, categoriaId: catRec, contaId: conta, parcelas: [{ numero: 1, vencimento: hoje, valor: 150 }] })).corpo.id;
    const osId = randomUUID();
    const os = {
      id: osId, numero: 0, situacao: 'concluida', dataInicio: hoje, dataConclusao: hoje, receitaId: receita,
      servicos: [{ id: 's1', servicoId: servico, descricao: 'CUSTO SERVICO', quantidade: 1, valorUnitario: 100, custo: 1 }],
      produtos: [{ id: 'p1', produtoId: peca, descricao: 'CUSTO PECA', quantidade: 1, valorUnitario: 50 }],
    };
    const salva = (await chamar('PUT', `/ordens-servico/${osId}`, tokA, os)).corpo as { servicos: { custo?: number }[]; produtos: { custo?: number }[] };
    assert.deepEqual([salva.servicos[0].custo, salva.produtos[0].custo], [25, 99], 'o custo mandado pelo front é ignorado');
    await custo(peca, 10);
    const editada = (await chamar('PUT', `/ordens-servico/${osId}`, tokA, { ...os, ...salva, observacoes: 'editada' })).corpo as { produtos: { custo?: number }[] };
    assert.equal(editada.produtos[0].custo, 99, 'OS concluída editada mantém o custo da conclusão');
    // Lucro e margem do mês incluem a OS (150 − 25 − 99) e a venda
    const porMes = await rel('situacao-de-custo-margem-e-lucro-por-mes', `${dia}&origem=os`);
    assert.deepEqual(porMes.linhas.filter((l) => Number(l.vendas) > 0).map((l) => [l.vendas, l.custo, l.liquido, l.lucro, l.margem]), [[1, 124, 150, 26, 17.33]]);
    const grafico = await rel('grafico-de-lucro-bruto-e-margem-por-mes', `${dia}&origem=os`);
    assert.equal(grafico.destaques.find((d) => d.rotulo === 'Lucro bruto')?.valor, 26);
    // Reaberta, a OS fica sem custo (ao concluir de novo, vale o de então)
    const reaberta = (await chamar('PUT', `/ordens-servico/${osId}`, tokA, { ...os, situacao: 'andamento' })).corpo as { produtos: { custo?: number }[] };
    assert.equal(reaberta.produtos[0].custo, undefined);

    if (!gaveta.sessao) {
      const s = (await chamar('GET', `/caixa/sessoes/${sessao}`, tokA)).corpo as { sistema: number };
      assert.equal((await chamar('POST', `/caixa/sessoes/${sessao}/fechar`, tokA, { conferido: s.sistema })).status, 200);
    }
  });

  await passo('ERP: extrato de estoque (compra e OS lançam no servidor só a diferença; custo médio; venda, movimentação e importações no extrato; Histórico e Giro)', async () => {
    type Saldo = { id: string; gradeId: string | null; estoque: number; custoMedio: number | null; custoUltimaCompra: number | null };
    type Extrato = {
      itens: { id: string; data: string; origem: string; origemId: string | null; documento: string; quantidade: number; custoUnitario: number | null; custoMedio: number | null; saldo: number }[];
      total: number;
      contagens: Record<string, number>;
      resumo: Record<string, number>;
    };
    type ProdutoApi = { estoque: number; custoMedio?: number; custoUltimaCompra?: number; grade?: { id: string; estoque: number; custoMedio?: number; custoUltimaCompra?: number }[] };
    const hoje = new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);
    const produto = async (corpo: Record<string, unknown>) => {
      const r = await chamar('POST', '/produtos', tokA, { unidade: 'Unidade (UN)', ...corpo });
      assert.equal(r.status, 201, JSON.stringify(r.corpo));
      return r.corpo as { id: string; grade?: { id: string; combinacao: string[] }[] };
    };
    const tam = (await chamar('POST', '/estoque/variacoes', tokA, { descricao: 'Tamanho EXT', opcoes: [{ nome: 'P' }, { nome: 'M' }] })).corpo as { id: string; opcoes: { id: string; nome: string }[] };
    const op = (nome: string) => tam.opcoes.find((o) => o.nome === nome)!.id;
    const parafuso = (await produto({ nome: 'EXT PARAFUSO', valor: 1, conversaoAtiva: true, conversoes: [{ id: 'cx', unidadeCompra: 'Caixa (CX)', fator: 10 }] })).id;
    const camisa = await produto({
      nome: 'EXT CAMISA', formato: 'variacao', valor: 40,
      variacoes: [{ variacaoId: tam.id, opcoes: [op('P'), op('M')] }],
      grade: [{ combinacao: [op('P')], valor: 40 }, { combinacao: [op('M')], valor: 40 }],
    });
    const linhaP = camisa.grade!.find((g) => g.combinacao[0] === op('P'))!.id;
    const linhaM = camisa.grade!.find((g) => g.combinacao[0] === op('M'))!.id;
    const kit = (await produto({ nome: 'EXT KIT', formato: 'kit', valor: 50, kit: [{ produtoId: parafuso, quantidade: 2, valorUnitario: 1 }, { produtoId: camisa.id, gradeId: linhaM, quantidade: 1, valorUnitario: 40 }] })).id;
    const semControle = (await produto({ nome: 'EXT SEM CONTROLE', valor: 9, controlaEstoque: false })).id;
    const vendido = (await produto({ nome: 'EXT VENDIDO', valor: 3 })).id;

    /** [saldo, custo médio, custo da última compra] do produto ou da linha da grade */
    const saldoDe = async (id: string, gradeId?: string) => {
      const p = ((await chamar('GET', `/produtos?ids=${id}`, tokA)).corpo as ProdutoApi[])[0];
      const x = gradeId ? p.grade!.find((g) => g.id === gradeId)! : p;
      return [x.estoque, x.custoMedio ?? null, x.custoUltimaCompra ?? null];
    };
    const extrato = async (q: string) => {
      const r = await chamar('GET', `/estoque/extrato?${q}`, tokA);
      assert.equal(r.status, 200, JSON.stringify(r.corpo));
      return r.corpo as Extrato;
    };

    // Compra: 3 CX de parafuso (× 10 = 30 UN a R$ 2,00), camisa distribuída (P 2 e M 3, a R$ 12) e o produto sem controle
    const idC1 = randomUUID();
    const c1 = {
      id: idC1, numero: 0, movimento: 'compra', tipoCompra: 'produtos', fornecedorNome: 'Fornecedor EXT', nf: '771',
      dataCompra: '2026-09-05', dataRecebimento: '2026-09-05', horaRecebimento: '10:00',
      itens: [
        { id: 'a', produtoId: parafuso, quantidade: 3, valorUnitario: 20, conversao: 'cx', finalidade: 'revenda' },
        { id: 'b', produtoId: camisa.id, quantidade: 5, valorUnitario: 12, finalidade: 'revenda', distribuicao: [{ combinacao: [op('P')], quantidade: 2 }, { combinacao: [op('M')], quantidade: 3 }] },
        { id: 'c', produtoId: semControle, quantidade: 1, valorUnitario: 7, finalidade: 'revenda' },
      ],
    };
    const r1 = await chamar('PUT', `/compras/${idC1}`, tokA, c1);
    assert.equal(r1.status, 200, JSON.stringify(r1.corpo));
    const compra1 = r1.corpo as { numero: number; estoqueLancado: boolean; saldos: Saldo[] };
    assert.equal(compra1.estoqueLancado, true);
    assert.deepEqual(
      compra1.saldos.map((s) => [s.gradeId ?? s.id, s.estoque]).sort(),
      [[linhaM, 3], [linhaP, 2], [parafuso, 30], [semControle, 0]].sort(),
      'a resposta traz os saldos para a tela',
    );
    assert.deepEqual(await saldoDe(parafuso), [30, 2, 2]);
    assert.deepEqual(await saldoDe(camisa.id, linhaP), [2, 12, 12]);
    assert.deepEqual(await saldoDe(camisa.id, linhaM), [3, 12, 12]);
    assert.deepEqual(await saldoDe(semControle), [0, null, 7], 'sem controle de estoque: só o custo da última compra');

    // Salvar de novo sem mudar nada: o estoque não muda e as linhas do extrato ficam as mesmas
    const antes = await extrato(`produtoId=${parafuso}`);
    assert.deepEqual(antes.itens.map((l) => [l.origem, l.documento, l.quantidade, l.custoUnitario, l.saldo]), [['compra', String(compra1.numero), 30, 2, 30]]);
    assert.equal((await chamar('PUT', `/compras/${idC1}`, tokA, { ...c1, numero: compra1.numero })).status, 200);
    assert.deepEqual(await saldoDe(parafuso), [30, 2, 2]);
    assert.deepEqual((await extrato(`produtoId=${parafuso}`)).itens.map((l) => l.id), antes.itens.map((l) => l.id));

    // Saída manual de 5 e a 2ª compra (10 a R$ 3,25): custo médio (25 × 2 + 10 × 3,25) ÷ 35 = 2,3571
    assert.equal((await chamar('POST', '/estoque/movimentacoes', tokA, { data: '2026-09-10', descricao: 'Avaria', itens: [{ produtoId: parafuso, tipo: 'saida', quantidade: 5 }] })).status, 201);
    const idC2 = randomUUID();
    const c2 = { ...c1, id: idC2, nf: '772', dataCompra: '2026-09-12', dataRecebimento: '2026-09-12', itens: [{ id: 'a', produtoId: parafuso, quantidade: 10, valorUnitario: 3.25, finalidade: 'revenda' }] };
    assert.equal((await chamar('PUT', `/compras/${idC2}`, tokA, c2)).status, 200);
    assert.deepEqual(await saldoDe(parafuso), [35, 2.3571, 3.25]);

    // Editar a 1ª (3 → 2 CX): no saldo só a diferença (−10); custo médio refeito sobre o saldo sem ela: (5 × 2,3571 + 20 × 2) ÷ 25
    const c1b = { ...c1, numero: compra1.numero, itens: [{ ...c1.itens[0], quantidade: 2 }, c1.itens[1], c1.itens[2]] };
    assert.equal((await chamar('PUT', `/compras/${idC1}`, tokA, c1b)).status, 200);
    assert.deepEqual(await saldoDe(parafuso), [25, 2.0714, 2]);
    assert.deepEqual(await saldoDe(camisa.id, linhaM), [3, 12, 12], 'a camisa não mudou');

    // OS: 4 parafusos + 1 kit (a composição gravada no item: 2 parafusos e a camisa M) → saem 6 parafusos e 1 camisa M
    const idOs = randomUUID();
    const os = {
      id: idOs, numero: 0, situacao: 'aberta', dataInicio: '2026-09-15', horaInicio: '14:30', clienteNome: 'Cliente EXT', servicos: [],
      produtos: [
        { id: 'p1', produtoId: parafuso, descricao: 'EXT PARAFUSO', quantidade: 4, valorUnitario: 1 },
        { id: 'p2', produtoId: kit, descricao: 'EXT KIT', quantidade: 1, valorUnitario: 50, kit: [{ produtoId: parafuso, gradeId: null, quantidade: 2 }, { produtoId: camisa.id, gradeId: linhaM, quantidade: 1 }] },
      ],
    };
    const o1 = await chamar('PUT', `/ordens-servico/${idOs}`, tokA, os);
    assert.equal(o1.status, 200, JSON.stringify(o1.corpo));
    const osSalva = o1.corpo as { numero: number; estoqueBaixado: boolean; saldos: Saldo[] };
    assert.equal(osSalva.estoqueBaixado, true);
    const parafusoECamisa = async () => [(await saldoDe(parafuso))[0], (await saldoDe(camisa.id, linhaM))[0]];
    assert.deepEqual(await parafusoECamisa(), [19, 2]);
    // Editada (4 → 1 parafuso): volta só a diferença
    const osBase = { ...os, numero: osSalva.numero, produtos: [{ ...os.produtos[0], quantidade: 1 }, os.produtos[1]] };
    assert.equal((await chamar('PUT', `/ordens-servico/${idOs}`, tokA, osBase)).status, 200);
    assert.deepEqual(await parafusoECamisa(), [22, 2]);
    // Cancelada devolve tudo; reaberta baixa de novo; excluída devolve (e a resposta traz os saldos)
    const cancelada = (await chamar('PUT', `/ordens-servico/${idOs}`, tokA, { ...osBase, situacao: 'cancelada' })).corpo as { estoqueBaixado: boolean };
    assert.equal(cancelada.estoqueBaixado, false);
    assert.deepEqual(await parafusoECamisa(), [25, 3]);
    assert.equal((await chamar('PUT', `/ordens-servico/${idOs}`, tokA, { ...osBase, situacao: 'aberta' })).status, 200);
    assert.deepEqual(await parafusoECamisa(), [22, 2]);
    const exclOs = await chamar('DELETE', `/ordens-servico/${idOs}`, tokA);
    assert.equal(exclOs.status, 200, JSON.stringify(exclOs.corpo));
    assert.deepEqual((exclOs.corpo.saldos as Saldo[]).map((s) => s.estoque).sort(), [25, 3].sort());
    assert.deepEqual(await parafusoECamisa(), [25, 3]);

    // Excluir a 2ª compra: sai o que ela pôs; o custo médio fica (o estorno não mexe no custo, como antes)
    const exclC2 = await chamar('DELETE', `/compras/${idC2}`, tokA);
    assert.equal(exclC2.status, 200, JSON.stringify(exclC2.corpo));
    assert.deepEqual(await saldoDe(parafuso), [15, 2.0714, 2]);

    // Venda no PDV (hoje): o extrato pega o consumo gravado na venda; excluída, some
    const gaveta = ((await chamar('GET', '/caixa', tokA)).corpo as { contaId: string; valorGaveta: number; sessao: { id: string } | null }[])[0];
    const sessao = gaveta.sessao?.id ?? ((await chamar('POST', '/caixa/abrir', tokA, { contaId: gaveta.contaId, valor: gaveta.valorGaveta })).corpo as { id: string }).id;
    const dinheiro = ((await chamar('GET', '/formas-pagamento', tokA)).corpo as { id: string; meioNfe: string; nome: string }[]).find((f) => f.meioNfe === '01')!;
    const eu = ((await chamar('GET', '/usuarios', tokA)).corpo as { nome: string; voce: boolean }[]).find((u) => u.voce)!;
    const vender = async (produtoId: string, nome: string, quantidade: number) => {
      const id = randomUUID();
      const v = await chamar('POST', `/caixa/sessoes/${sessao}/vendas-pdv`, tokA, {
        id,
        itens: [{ produtoId, nome, quantidade, valor: 1 }],
        total: quantidade,
        pagamentos: [{ formaPagamentoId: dinheiro.id, nome: dinheiro.nome, valor: quantidade }],
        cliente: 'Maria EXT',
        responsavel: eu.nome,
      });
      assert.equal(v.status, 201, JSON.stringify(v.corpo));
      return { id, numero: (v.corpo as { numero: number }).numero };
    };
    const venda1 = await vender(parafuso, 'EXT PARAFUSO', 2);
    const venda2 = await vender(parafuso, 'EXT PARAFUSO', 1);
    assert.equal((await chamar('DELETE', `/caixa/vendas-pdv/${venda2.id}`, tokA)).status, 200);
    assert.equal((await saldoDe(parafuso))[0], 13);
    const todo = await extrato(`produtoId=${parafuso}`);
    assert.deepEqual(
      todo.itens.map((l) => [l.data, l.origem, l.quantidade, l.saldo]),
      [
        ['2026-09-05', 'compra', 20, 20],
        ['2026-09-10', 'movimentacao', -5, 15],
        [hoje, 'venda_pdv', -2, 13],
      ],
    );
    assert.deepEqual([todo.itens[2].documento, todo.itens[2].origemId, todo.itens[2].custoUnitario], [String(venda1.numero), venda1.id, 2.0714]);
    // Período, entradas/saídas e página
    const setembro = await extrato(`produtoId=${parafuso}&de=2026-09-01&ate=2026-09-30`);
    assert.deepEqual(setembro.resumo, { saldoInicial: 0, entradas: 20, saidas: 5, saldoFinal: 15, saldoAtual: 13 });
    assert.deepEqual(setembro.contagens, { todos: 2, entrada: 1, saida: 1 });
    assert.deepEqual((await extrato(`produtoId=${parafuso}&de=2026-09-01&ate=2026-09-30&tipo=saida`)).itens.map((l) => [l.origem, l.saldo]), [['movimentacao', 15]]);
    assert.equal((await extrato(`produtoId=${parafuso}&limite=1&pagina=2`)).itens[0].origem, 'movimentacao');
    assert.equal((await chamar('GET', `/estoque/extrato?produtoId=${parafuso}`, tokB)).status, 404, 'outra empresa não vê');

    // Histórico de movimentações (setembro): cada entrada e saída, com o saldo depois dela
    type Rel = { linhas: Record<string, string | number | null>[]; destaques: { rotulo: string; valor: number }[] };
    const rel = async (chave: string, q: string) => {
      const r = await chamar('GET', `/relatorios/estoque/${chave}?${q}`, tokA);
      assert.equal(r.status, 200, `${chave}: ${JSON.stringify(r.corpo)}`);
      return r.corpo as Rel;
    };
    const periodo = 'de=2026-09-01&ate=2026-09-30';
    const hist = await rel('historico-de-movimentacoes', periodo);
    const ext = (l: Rel['linhas']) => l.filter((x) => String(x.produto).startsWith('EXT ')).map((x) => [x.data, x.produto, x.tipo, x.entrada, x.saida, x.saldo]);
    assert.deepEqual(
      ext(hist.linhas).sort(),
      [
        ['2026-09-05', 'EXT CAMISA - M', 'Compra', 3, null, 3],
        ['2026-09-05', 'EXT CAMISA - P', 'Compra', 2, null, 2],
        ['2026-09-05', 'EXT PARAFUSO', 'Compra', 20, null, 20],
        ['2026-09-10', 'EXT PARAFUSO', 'Movimentação manual', null, 5, 15],
      ].sort(),
    );
    assert.equal(hist.linhas.find((x) => x.produto === 'EXT PARAFUSO' && x.tipo === 'Compra')!.descricao, `Compra nº ${compra1.numero} · Fornecedor EXT · NF 771`);
    assert.deepEqual(ext((await rel('historico-de-movimentacoes', `${periodo}&movimento=saidas`)).linhas).map((x) => x[2]), ['Movimentação manual']);
    assert.equal((await chamar('GET', '/relatorios/estoque/historico-de-movimentacoes', tokA)).status, 400, 'período obrigatório');

    // Giro (setembro). Parafuso: inicial 0, entra 20, sai 5, final 15; médio = (0 × 4 + 20 × 5 + 15 × 21) ÷ 30 = 13,833;
    // giro = 5 ÷ 13,833 = 0,36; dias = 30 ÷ 0,36 = 83
    const giro = await rel('giro-de-estoque', periodo);
    const colunasGiro = ['inicial', 'entradas', 'saidas', 'final', 'medio', 'giro', 'dias'];
    const lg = (nome: string) => colunasGiro.map((k) => giro.linhas.find((x) => x.produto === nome)?.[k]);
    assert.deepEqual(lg('EXT PARAFUSO'), [0, 20, 5, 15, 13.833, 0.36, 83]);
    assert.deepEqual(lg('EXT CAMISA - P'), [0, 2, 0, 2, 1.733, 0, null]);
    assert.ok(!giro.linhas.some((x) => ['EXT SEM CONTROLE', 'EXT KIT', 'EXT CAMISA'].includes(String(x.produto))), 'kit, o pai com variação e o sem controle não entram');
    assert.ok(giro.destaques.find((d) => d.rotulo === 'Sem saída no período')!.valor >= 2);

    // Importação do navegador: compra com o estoque já lançado e OS com o estoque já baixado (o efeito já está no saldo:
    // o navegador aplicou na época — simulado direto no banco): o extrato só registra
    await pool.query('update estoque_produtos set estoque = estoque + 4 - 1 where id = $1', [parafuso]);
    const compraAntiga = {
      id: randomUUID(), numero: 0, movimento: 'compra', tipoCompra: 'produtos', fornecedorNome: 'Antigo', dataCompra: '2026-08-20', dataRecebimento: '2026-08-20', estoqueLancado: true,
      itens: [{ id: 'x', produtoId: parafuso, quantidade: 4, valorUnitario: 2.5, finalidade: 'revenda' }],
    };
    assert.equal((await chamar('POST', '/compras/importar', tokA, { compras: [compraAntiga] })).corpo.importadas, 1);
    const osAntiga = {
      id: randomUUID(), numero: 0, situacao: 'concluida', dataInicio: '2026-08-21', dataConclusao: '2026-08-21', estoqueBaixado: true, servicos: [],
      produtos: [{ id: 'y', produtoId: parafuso, descricao: 'EXT PARAFUSO', quantidade: 1, valorUnitario: 1 }],
    };
    assert.equal((await chamar('POST', '/ordens-servico/importar', tokA, { ordens: [osAntiga] })).corpo.importadas, 1);
    assert.deepEqual(await saldoDe(parafuso), [16, 2.0714, 2], 'importar não mexe no saldo nem no custo');
    assert.deepEqual(
      (await extrato(`produtoId=${parafuso}&ate=2026-08-31`)).itens.map((l) => [l.data, l.origem, l.quantidade]),
      [['2026-08-20', 'compra', 4], ['2026-08-21', 'ordem_servico', -1]],
    );

    // Produto que só tem venda: o histórico no estoque não deixa excluir
    await vender(vendido, 'EXT VENDIDO', 1);
    const excl = await chamar('POST', '/produtos/excluir', tokA, { ids: [vendido] });
    assert.equal(excl.status, 409, JSON.stringify(excl.corpo));
    assert.match(excl.corpo.erro, /movimentações de estoque/);

    // Em todo o banco do teste (todos os passos: vendas alteradas e excluídas, compras, OS, movimentações e
    // importações), o saldo de cada produto é a soma do extrato
    const divergencias = (await pool.query('select p.nome, d.estoque, d.extrato from estoque_divergencias() d join estoque_produtos p on p.id = d.produto_id')).rows;
    assert.deepEqual(divergencias, [], 'saldo = soma do extrato');

    // Agendador: Giro e Histórico em PDF
    const chaves = ((await chamar('GET', '/relatorios/agendaveis', tokA)).corpo as { relatorios: { chave: string }[] }).relatorios.map((r) => r.chave);
    assert.ok(['giro-de-estoque', 'historico-de-movimentacoes'].every((k) => chaves.includes(k)));
    const ag = await chamar('POST', '/relatorios/agendamentos', tokA, {
      nome: 'Estoque',
      relatorios: [
        { relatorio: 'giro-de-estoque', tipoPeriodo: 'movimentacao', periodo: 'mes-atual' },
        { relatorio: 'historico-de-movimentacoes', tipoPeriodo: 'movimentacao', periodo: 'mes-atual' },
      ],
      recorrencia: { unidade: 'dia', cada: 1 },
      horario: '07:00',
      emails: ['dono@a.com'],
      mensagem: 'Estoque do mês.',
    });
    assert.equal(ag.status, 201, JSON.stringify(ag.corpo));
    const antesEnvio = emailsEmConsole.length;
    const envio = await chamar('POST', `/relatorios/agendamentos/${ag.corpo.id}/enviar`, tokA);
    assert.equal(envio.corpo.situacao, 'enviado', JSON.stringify(envio.corpo));
    const anexos = (emailsEmConsole[antesEnvio] as { anexos?: { conteudo: Buffer }[] }).anexos ?? [];
    assert.ok(anexos.length === 2 && anexos.every((x) => x.conteudo.subarray(0, 4).toString() === '%PDF'), 'dois PDFs');
    await chamar('DELETE', `/relatorios/agendamentos/${ag.corpo.id}`, tokA);

    if (!gaveta.sessao) {
      const s = (await chamar('GET', `/caixa/sessoes/${sessao}`, tokA)).corpo as { sistema: number };
      assert.equal((await chamar('POST', `/caixa/sessoes/${sessao}/fechar`, tokA, { conferido: s.sistema })).status, 200);
    }
  });

  await passo('ERP: anexos no bucket privado do R2 (envio, link assinado, exclusão junto com o lançamento)', async () => {
    const { createServer: criarHttp } = await import('node:http');
    const objetos = new Map<string, Buffer>();
    const r2 = criarHttp((req, res) => {
      const url = new URL(req.url!, 'http://x');
      const chave = decodeURIComponent(url.pathname).replace(/^\/s3\/anexos-teste\//, '');
      if (!req.headers.authorization?.startsWith('AWS4-HMAC-SHA256')) return void res.writeHead(403).end();
      if (req.method === 'PUT') {
        const partes: Buffer[] = [];
        req.on('data', (p: Buffer) => partes.push(p)).on('end', () => {
          objetos.set(chave, Buffer.concat(partes));
          res.writeHead(200).end();
        });
        return;
      }
      if (req.method === 'DELETE') {
        objetos.delete(chave);
        return void res.writeHead(204).end();
      }
      res.writeHead(400).end();
    }).listen(0);
    await new Promise((r) => r2.once('listening', r));
    const antes = { ...env };
    Object.assign(env, { R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's', R2_ENDPOINT: `http://127.0.0.1:${(r2.address() as AddressInfo).port}/s3`, R2_BUCKET_ANEXOS: 'anexos-teste' });
    const enviar = (nome: string, corpo: string | Buffer, tok = tokA) =>
      fetch(`${base}/arquivos?nome=${encodeURIComponent(nome)}`, { method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/octet-stream' }, body: typeof corpo === "string" ? corpo : new Uint8Array(corpo) })
        .then(async (r) => ({ status: r.status, corpo: await r.json().catch(() => null) }));
    const enviarFoto = (nome: string, corpo: Buffer) =>
      fetch(`${base}/arquivos/foto?nome=${encodeURIComponent(nome)}`, { method: 'POST', headers: { authorization: `Bearer ${tokA}`, 'content-type': 'application/octet-stream' }, body: new Uint8Array(corpo) })
        .then(async (r) => ({ status: r.status, corpo: await r.json().catch(() => null) }));
    try {
      const pdf = await enviar('C:\\pasta\\comprovante luz.pdf', '%PDF-1.4 teste');
      assert.equal(pdf.status, 201, JSON.stringify(pdf.corpo));
      assert.equal(pdf.corpo.nome, 'comprovante luz.pdf', 'só o nome, sem a pasta');
      assert.equal(pdf.corpo.tipo, 'application/pdf');
      assert.equal(pdf.corpo.tamanho, 14);
      assert.equal(objetos.get(`${tenantA}/${pdf.corpo.id}`)?.toString(), '%PDF-1.4 teste', 'gravado no bucket com a chave da empresa');
      assert.equal((await enviar('virus.exe', 'MZ')).status, 400, 'tipo não permitido');
      assert.equal((await enviar('vazio.pdf', '')).status, 400);

      // Foto de produto: só imagem, até 2 MB, na subpasta "produtos" da empresa
      const foto = await enviarFoto('frente.png', Buffer.from('png-de-teste'));
      assert.equal(foto.status, 201, JSON.stringify(foto.corpo));
      assert.equal(foto.corpo.tipo, 'image/png');
      assert.ok(objetos.has(`${tenantA}/produtos/${foto.corpo.id}`), 'foto na subpasta produtos da empresa');
      assert.equal((await chamar('GET', `/arquivos/${foto.corpo.id}/link`, tokA)).status, 200);
      const fotoPdf = await enviarFoto('manual.pdf', Buffer.from('%PDF'));
      assert.equal(fotoPdf.status, 400, 'foto só aceita imagem');
      const grande = await enviarFoto('grande.jpg', Buffer.alloc(2 * 1024 * 1024 + 1));
      assert.equal(grande.status, 400);
      assert.equal(grande.corpo.erro, 'O arquivo passa de 2 MB');
      assert.equal((await chamar('DELETE', `/arquivos/${foto.corpo.id}`, tokA)).status, 204);
      assert.equal(objetos.has(`${tenantA}/produtos/${foto.corpo.id}`), false, 'excluir apaga a foto do bucket');

      const link = await chamar('GET', `/arquivos/${pdf.corpo.id}/link`, tokA);
      assert.equal(link.status, 200, JSON.stringify(link.corpo));
      assert.match(link.corpo.url, /\/anexos-teste\//);
      assert.match(link.corpo.url, /X-Amz-Expires=300/);
      assert.match(link.corpo.url, /X-Amz-Signature=/);
      assert.equal((await chamar('GET', `/arquivos/${pdf.corpo.id}/link`, tokB)).status, 404, 'outra empresa não acessa');

      // Excluir o lançamento apaga o anexo (registro e arquivo no R2)
      const cats = (await chamar('GET', '/categorias-financeiras', tokA)).corpo as { id: string; tipo: string; paiId: string | null }[];
      const lanc = await chamar('POST', '/lancamentos', tokA, {
        tipo: 'despesa', competencia: '2026-10-01', descricao: 'Com anexo', valor: 50, categoriaId: cats.find((c) => c.tipo === 'despesa' && c.paiId)!.id,
        anexos: [{ id: 'a1', forma: 'arquivo', nome: 'comprovante luz.pdf', tipo: 'Comprovante', descricao: '', arquivoId: pdf.corpo.id }],
        parcelas: [{ numero: 1, vencimento: '2026-10-10', valor: 50 }],
      });
      assert.equal(lanc.status, 201, JSON.stringify(lanc.corpo));
      assert.equal(lanc.corpo.anexos[0].arquivoId, pdf.corpo.id);
      // Arquivo inexistente (ou de outra empresa) não entra
      const outro = { ...lanc.corpo, anexos: [{ ...lanc.corpo.anexos[0], arquivoId: crypto.randomUUID() }] };
      assert.equal((await chamar('PUT', `/lancamentos/${lanc.corpo.id}`, tokA, outro)).status, 400);
      // Trocar o anexo apaga o que saiu (registro e bucket)
      const xml = await enviar('nota.xml', '<nfe/>');
      assert.equal(xml.status, 201);
      const trocado = await chamar('PUT', `/lancamentos/${lanc.corpo.id}`, tokA, {
        ...lanc.corpo,
        anexos: [],
        parcelas: lanc.corpo.parcelas.map((p: object) => ({ ...p, anexos: [{ id: 'a2', forma: 'arquivo', nome: 'nota.xml', tipo: 'Nota fiscal', descricao: '', arquivoId: xml.corpo.id }] })),
      });
      assert.equal(trocado.status, 200, JSON.stringify(trocado.corpo));
      assert.equal((await chamar('GET', `/arquivos/${pdf.corpo.id}/link`, tokA)).status, 404);
      assert.equal(objetos.has(`${tenantA}/${pdf.corpo.id}`), false, 'o anexo removido sai do bucket');
      assert.equal(objetos.has(`${tenantA}/${xml.corpo.id}`), true, 'o da parcela continua');
      assert.equal((await chamar('DELETE', '/lancamentos', tokA, { ids: [lanc.corpo.id] })).corpo.excluidos, 1);
      assert.equal(objetos.has(`${tenantA}/${xml.corpo.id}`), false, 'excluir o lançamento apaga os anexos das parcelas');

      // Mesmo arquivo em dois lançamentos (edição em lote): só sai do bucket quando nenhum usa mais
      const comp = await enviar('comum.pdf', '%PDF comum');
      const base = { tipo: 'despesa', competencia: '2026-10-01', valor: 10, categoriaId: cats.find((c) => c.tipo === 'despesa' && c.paiId)!.id };
      const anexo = [{ id: 'x', forma: 'arquivo', nome: 'comum.pdf', tipo: 'Outros', descricao: '', arquivoId: comp.corpo.id }];
      const l1 = await chamar('POST', '/lancamentos', tokA, { ...base, descricao: 'Lote 1', parcelas: [{ numero: 1, vencimento: '2026-10-10', valor: 10, anexos: anexo }] });
      const l2 = await chamar('POST', '/lancamentos', tokA, { ...base, descricao: 'Lote 2', parcelas: [{ numero: 1, vencimento: '2026-10-10', valor: 10, anexos: anexo }] });
      assert.equal(l1.status, 201);
      assert.equal(l2.status, 201);
      await chamar('DELETE', '/lancamentos', tokA, { ids: [l1.corpo.id] });
      assert.equal(objetos.has(`${tenantA}/${comp.corpo.id}`), true, 'ainda usado pelo lançamento 2');
      assert.equal((await chamar('GET', `/arquivos/${comp.corpo.id}/link`, tokA)).status, 200);
      await chamar('DELETE', '/lancamentos', tokA, { ids: [l2.corpo.id] });
      assert.equal(objetos.has(`${tenantA}/${comp.corpo.id}`), false, 'sem uso: apagado');

      // Excluir direto
      const img = await enviar('nota.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      assert.equal(img.status, 201);
      assert.equal((await chamar('DELETE', `/arquivos/${img.corpo.id}`, tokB)).status, 404);
      assert.equal((await chamar('DELETE', `/arquivos/${img.corpo.id}`, tokA)).status, 204);
      assert.equal(objetos.size, 0);
    } finally {
      r2.close();
      Object.assign(env, antes);
    }
  });

  await passo('Fotos de produto: busca de imagens (DuckDuckGo, Bing de reserva) e download só de endereço público', async () => {
    const { createServer: criarHttp } = await import('node:http');
    // Buscadores e site de imagem falsos
    let ddgFora = false;
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const fonte = criarHttp((req, res) => {
      const url = new URL(req.url!, 'http://x');
      if (url.pathname === '/ddg/') {
        if (ddgFora) return void res.writeHead(200, { 'content-type': 'text/html' }).end('<html>Verify you are human</html>');
        return void res.writeHead(200, { 'content-type': 'text/html' }).end(`<script>vqd="4-123-456";</script>`);
      }
      if (url.pathname === '/ddg/i.js') {
        assert.equal(url.searchParams.get('vqd'), '4-123-456');
        assert.equal(url.searchParams.get('p'), '1', 'SafeSearch estrito');
        assert.equal(url.searchParams.get('q'), 'coca cola lata produto');
        const results = [
          { image: 'https://loja.com/coca.jpg', thumbnail: 'https://tse.bing.net/coca', width: 1200, height: 1200, title: 'Coca Cola Lata 350ml', url: 'https://loja.com/p' },
          { image: 'https://loja.com/coca.jpg', thumbnail: 'https://tse.bing.net/coca', width: 1200, height: 1200, title: 'Coca Cola Lata (repetida)', url: 'https://loja.com/p2' },
          { image: 'https://xvideos.com/coca.jpg', title: 'Coca cola', url: 'https://x' },
          { image: 'https://loja.com/praia.jpg', title: 'Praia ensolarada', url: 'https://turismo.com/praia' },
        ];
        return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ results }));
      }
      if (url.pathname === '/bing/images/search') {
        const item = (murl: string, t: string) => `<a class="iusc" m="{&quot;murl&quot;:&quot;${murl}&quot;,&quot;turl&quot;:&quot;https://ts.bing.net/x&amp;pid=15&quot;,&quot;t&quot;:&quot;${t}&quot;}">`;
        return void res.writeHead(200, { 'content-type': 'text/html' }).end(`<html>${item('https://mercado.com/pizza.jpg', 'Pizza Mussarela')}${item('https://mercado.com/pizza2.png', 'Pizza grande')}</html>`);
      }
      if (url.pathname === '/img/foto.png') return void res.writeHead(200, { 'content-type': 'image/png' }).end(png);
      if (url.pathname === '/img/redireciona') return void res.writeHead(302, { location: '/img/foto.png' }).end();
      if (url.pathname === '/img/pagina') return void res.writeHead(200, { 'content-type': 'text/html' }).end('<html/>');
      res.writeHead(404).end();
    }).listen(0);
    await new Promise((r) => fonte.once('listening', r));
    const porta = (fonte.address() as AddressInfo).port;
    const antes = { IMAGENS_DDG_URL: env.IMAGENS_DDG_URL, IMAGENS_BING_URL: env.IMAGENS_BING_URL, IMAGENS_PERMITIR_LOCAL: env.IMAGENS_PERMITIR_LOCAL };
    Object.assign(env, { IMAGENS_DDG_URL: `http://127.0.0.1:${porta}/ddg`, IMAGENS_BING_URL: `http://127.0.0.1:${porta}/bing` });
    try {
      assert.equal((await fetch(`${base}/imagens/buscar?q=coca`)).status, 401, 'só usuário logado');
      assert.equal((await chamar('GET', '/imagens/buscar?q=a', tokA)).status, 400, 'pelo menos 2 letras');
      // DuckDuckGo: sem repetidos, sem endereço adulto, sem resultado sem relação com o termo
      const ddg = await chamar('GET', `/imagens/buscar?q=${encodeURIComponent('coca cola lata')}`, tokA);
      assert.equal(ddg.status, 200, JSON.stringify(ddg.corpo));
      assert.deepEqual(ddg.corpo.itens.map((i: { url: string }) => i.url), ['https://loja.com/coca.jpg']);
      assert.deepEqual(ddg.corpo.itens[0], { url: 'https://loja.com/coca.jpg', miniatura: 'https://tse.bing.net/coca', largura: 1200, altura: 1200, titulo: 'Coca Cola Lata 350ml', fonte: 'duckduckgo' });
      // DuckDuckGo bloqueado (captcha): cai no Bing
      ddgFora = true;
      const bing = await chamar('GET', '/imagens/buscar?q=pizza', tokA);
      assert.equal(bing.status, 200, JSON.stringify(bing.corpo));
      assert.deepEqual(bing.corpo.itens.map((i: { url: string; fonte: string }) => [i.url, i.fonte]), [['https://mercado.com/pizza.jpg', 'bing'], ['https://mercado.com/pizza2.png', 'bing']]);
      assert.equal(bing.corpo.itens[0].miniatura, 'https://ts.bing.net/x&pid=15');
      // Download: rede interna é recusada (o servidor não vira ponte para a rede local)
      const local = await chamar('GET', `/imagens/baixar?url=${encodeURIComponent(`http://127.0.0.1:${porta}/img/foto.png`)}`, tokA);
      assert.equal(local.status, 400);
      assert.match(local.corpo.erro, /não permitido/);
      assert.equal((await chamar('GET', `/imagens/baixar?url=${encodeURIComponent('file:///etc/passwd')}`, tokA)).status, 400);
      // Liberando o local (só no teste): baixa imagem, segue redirecionamento e recusa o que não é imagem
      Object.assign(env, { IMAGENS_PERMITIR_LOCAL: true });
      const baixar = (caminho: string) => fetch(`${base}/imagens/baixar?url=${encodeURIComponent(`http://127.0.0.1:${porta}${caminho}`)}`, { headers: { authorization: `Bearer ${tokA}` } });
      const img = await baixar('/img/redireciona');
      assert.equal(img.status, 200);
      assert.equal(img.headers.get('content-type'), 'image/png');
      assert.deepEqual(Buffer.from(await img.arrayBuffer()), png);
      const html = await baixar('/img/pagina');
      assert.equal(html.status, 502);
      assert.match((await html.json()).erro, /não devolveu uma imagem/);
    } finally {
      fonte.close();
      Object.assign(env, antes);
    }
  });

  await passo('IA: chave no /adm (cifrada, nunca volta) e "Preencher com a ajuda da IA" no ERP', async () => {
    const { createServer: criarHttp } = await import('node:http');
    const pedidos: { url: string; chave: string; corpo: string }[] = [];
    const gemini = criarHttp((req, res) => {
      const partes: Buffer[] = [];
      req.on('data', (p: Buffer) => partes.push(p)).on('end', () => {
        const chave = String(req.headers['x-goog-api-key'] ?? '');
        pedidos.push({ url: req.url!, chave, corpo: Buffer.concat(partes).toString() });
        res.setHeader('content-type', 'application/json');
        if (chave !== 'chave-certa-1234') return void res.writeHead(400).end(JSON.stringify({ error: { message: 'API key not valid. Please pass a valid API key.' } }));
        if (req.method === 'GET') return void res.end(JSON.stringify({ name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' }));
        // Como o Gemini real: opção vazia em enum do responseSchema é recusada
        const props = JSON.parse(pedidos.at(-1)!.corpo).generationConfig?.responseSchema?.properties ?? {};
        const vazio = Object.entries(props as Record<string, { enum?: string[] }>).find(([, v]) => v.enum?.some((x) => !x));
        if (vazio) return void res.writeHead(400).end(JSON.stringify({ error: { message: `response_schema.properties[${vazio[0]}].enum: cannot be empty` } }));
        // Agente Rino-I.A (descrição de produto): HTML com sujeira para conferir a limpeza
        if (pedidos.at(-1)!.corpo.includes('Agente Rino-I.A')) {
          const html = '```html\n<p onclick="roubar()" class="x">A <strong>PIZZA</strong> <span>boa</span></p><script>alert(1)</script><ul><li style="color:red">Massa fina</li></ul><img src=x onerror=alert(1)><a href="javascript:alert(1)">x</a>\n```';
          return void res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: html }] } }] }));
        }
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        tipoDocumento: 'boleto',
                        descricao: 'Boleto de cobrança de mensalidade EasyGourmet',
                        fornecedorNome: 'Test Account Company Name',
                        fornecedorDocumento: '33.034.858/0001-26',
                        competencia: '2026-10-14',
                        valor: 12,
                        vencimento: '2026-11-18',
                        formaPagamento: 'boleto',
                        linhaDigitavel: '40390.00007 33034.858002 00229.968011 1 16340000001200',
                        codigoReferencia: '229968',
                        observacao: '',
                      }),
                    },
                  ],
                },
              },
            ],
          }),
        );
      });
    }).listen(0);
    await new Promise((r) => gemini.once('listening', r));
    const antes = { GEMINI_URL: env.GEMINI_URL, R2_BUCKET_ANEXOS: env.R2_BUCKET_ANEXOS };
    // Sem bucket de anexos neste passo (o anexo é coberto no teste dos anexos)
    Object.assign(env, { GEMINI_URL: `http://127.0.0.1:${(gemini.address() as AddressInfo).port}`, R2_BUCKET_ANEXOS: '' });
    const enviar = (corpo: string, nome = 'boleto.pdf') =>
      fetch(`${base}/importacoes?nome=${encodeURIComponent(nome)}`, { method: 'POST', headers: { authorization: `Bearer ${tokA}`, 'content-type': 'application/octet-stream' }, body: corpo }).then(async (r) => ({
        status: r.status,
        corpo: await r.json().catch(() => null),
      }));
    try {
      assert.equal((await enviar('%PDF-1.4 boleto')).status, 409, 'sem configuração no /adm');
      assert.equal((await chamar('POST', '/agente-ia/descricao-produto', tokA, { nome: 'PIZZA MUSSARELA' })).status, 409, 'Agente Rino-I.A sem configuração');
      assert.equal((await chamar('GET', '/plataforma/ia', operador)).status, 403, 'só master');
      assert.equal((await chamar('PUT', '/plataforma/ia', master, { provedor: 'gemini', modelo: 'gemini-2.5-flash', chave: 'chave-errada' })).status, 502, 'chave inválida não é gravada');
      assert.equal((await chamar('GET', '/plataforma/ia', master)).corpo.configurado, false);
      const salvo = await chamar('PUT', '/plataforma/ia', master, { provedor: 'gemini', modelo: 'gemini-2.5-flash', chave: 'chave-certa-1234' });
      assert.equal(salvo.status, 200, JSON.stringify(salvo.corpo));
      assert.equal(salvo.corpo.chaveFinal, '1234');
      // Agente Rino-I.A: descrição em HTML simples, limpa (sem script, eventos, estilos, imagem nem link javascript:)
      assert.equal((await chamar('POST', '/agente-ia/descricao-produto', tokA, { nome: 'P' })).status, 400);
      const descricao = await chamar('POST', '/agente-ia/descricao-produto', tokA, { nome: 'PIZZA MUSSARELA', categoria: 'Pizzas', unidade: 'Unidade (UN)' });
      assert.equal(descricao.status, 200, JSON.stringify(descricao.corpo));
      assert.equal(descricao.corpo.html, '<p>A <strong>PIZZA</strong> boa</p><ul><li>Massa fina</li></ul><a>x</a>');
      assert.match(pedidos.at(-1)!.corpo, /Produto: PIZZA MUSSARELA\\nCategoria: Pizzas/, 'o nome e a categoria vão para a IA');
      const prompt1 = pedidos.at(-1)!.corpo;
      assert.match(prompt1, /NÃO escreva o nome do produto/, 'o card já mostra o nome');
      assert.match(prompt1, /Escreva de forma comercial/, 'empresa comum: tom comercial');
      // Ingredientes da ficha técnica; sem formatação: só parágrafos (lista e negrito saem)
      const simples = await chamar('POST', '/agente-ia/descricao-produto', tokA, { nome: 'AÇAÍ 300ML', ingredientes: ['Açaí', 'Uva', 'Granola', 'Leite em pó'], formatado: false });
      assert.equal(simples.status, 200, JSON.stringify(simples.corpo));
      assert.equal(simples.corpo.html, '<p>A PIZZA boa</p><p>Massa fina</p><a>x</a>');
      assert.match(pedidos.at(-1)!.corpo, /Ingredientes \(ficha técnica\): Açaí, Uva, Granola, Leite em pó/);
      assert.match(pedidos.at(-1)!.corpo, /texto corrido, sem listas/);
      // Empresa "Gourmet": tom de cardápio
      const lida = (await chamar('GET', '/empresa', tokA)).corpo;
      // A consulta traz o CNAE com a descrição; a gravação recebe só o código
      const empresa = { ...lida, cnae: lida.cnae?.codigo };
      const gourmet = await chamar('PUT', '/empresa', tokA, { ...empresa, vendeGourmet: true });
      assert.equal(gourmet.status, 200, JSON.stringify(gourmet.corpo));
      assert.equal(gourmet.corpo.vendeGourmet, true);
      await chamar('POST', '/agente-ia/descricao-produto', tokA, { nome: 'AÇAÍ 300ML' });
      assert.match(pedidos.at(-1)!.corpo, /como num cardápio, de forma apetitosa/);
      assert.equal((await chamar('PUT', '/empresa', tokA, { ...empresa, vendeGourmet: false })).status, 200);
      assert.ok(!JSON.stringify(salvo.corpo).includes('chave-certa'), 'a chave não volta');
      // Trocar só o modelo mantém a chave
      assert.equal((await chamar('PUT', '/plataforma/ia', master, { provedor: 'gemini', modelo: 'gemini-2.5-flash' })).status, 200);
      assert.equal((await chamar('POST', '/plataforma/ia/testar', master)).corpo.modelo, 'gemini-2.5-flash');
      assert.ok(Array.isArray((await chamar('GET', '/plataforma/ia/modelos', master)).corpo), 'lista de modelos da chave');
      const logs = await chamar('GET', '/plataforma/logs?entidade=integracao_ia', master);
      assert.ok(logs.corpo.itens.length >= 2 && !JSON.stringify(logs.corpo).includes('chave-certa'), 'log sem o segredo');

      assert.equal((await enviar('MZ', 'virus.exe')).status, 400, 'só PDF e imagem');
      // Envio: vira pendente "processando"; a IA lê em segundo plano
      const pronto = async (id: string) => {
        for (let i = 0; i < 50; i++) {
          const d = ((await chamar('GET', '/importacoes', tokA)).corpo as { id: string; situacao: string }[]).find((x) => x.id === id);
          if (d && d.situacao !== 'processando') return d as Record<string, any>;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error('a leitura não terminou');
      };
      const r = await enviar('%PDF-1.4 boleto');
      assert.equal(r.status, 201, JSON.stringify(r.corpo));
      assert.equal(r.corpo.situacao, 'processando');
      assert.equal(r.corpo.nomeArquivo, 'boleto.pdf');
      const d1 = await pronto(r.corpo.id);
      assert.equal(d1.situacao, 'pronto', JSON.stringify(d1));
      assert.equal(d1.extracao.valor, 12);
      assert.equal(d1.extracao.vencimento, '2026-11-18');
      assert.equal(d1.extracao.fornecedorDocumento, '33034858000126');
      assert.equal(d1.extracao.linhaDigitavel, '40390000073303485800200229968011116340000001200');
      assert.equal(d1.pessoaNome, 'TEST ACCOUNT COMPANY NAME', 'fornecedor cadastrado pelo CNPJ');
      assert.ok(d1.formaPagamentoId, 'forma "Boleto bancário" da empresa');
      assert.equal(d1.enviadoPorNome, 'Admin Empresa A');
      assert.equal(d1.tipoLancamento, 'despesa');
      const pedidoIa = pedidos.find((p) => p.url.includes(':generateContent') && p.corpo.includes('inline_data'))!;
      assert.match(pedidoIa.corpo, /application\/pdf/);
      assert.match(pedidoIa.corpo, /responseSchema/);
      // De novo: acha o fornecedor (não duplica)
      const d2 = await pronto((await enviar('%PDF-1.4 boleto')).corpo.id);
      assert.equal(d2.pessoaId, d1.pessoaId);
      // "Transformar em" receita
      assert.equal((await chamar('PATCH', `/importacoes/${d2.id}`, tokA, { tipoLancamento: 'receita' })).corpo.tipoLancamento, 'receita');
      // Outra empresa não vê
      assert.equal(((await chamar('GET', '/importacoes', tokB)).corpo as unknown[]).length, 0);
      // Resolver (lançamento criado a partir do documento) tira dos pendentes
      const cats = (await chamar('GET', '/categorias-financeiras', tokA)).corpo as { id: string; tipo: string; paiId: string | null }[];
      const lanc = await chamar('POST', '/lancamentos', tokA, {
        tipo: 'despesa', competencia: '2026-10-14', descricao: 'Boleto EasyGourmet', valor: 12, fornecedorId: d1.pessoaId, categoriaId: cats.find((c) => c.tipo === 'despesa' && c.paiId)!.id,
        parcelas: [{ numero: 1, vencimento: '2026-11-18', valor: 12 }],
      });
      assert.equal((await chamar('POST', `/importacoes/${d1.id}/resolver`, tokA, { lancamentoId: lanc.corpo.id })).status, 204);
      const ids = ((await chamar('GET', '/importacoes', tokA)).corpo as { id: string }[]).map((x) => x.id);
      assert.ok(!ids.includes(d1.id) && ids.includes(d2.id));
      assert.equal((await chamar('DELETE', `/importacoes/${d2.id}`, tokA)).status, 204);
      assert.equal(((await chamar('GET', '/importacoes', tokA)).corpo as unknown[]).length, 0);
      await chamar('DELETE', '/lancamentos', tokA, { ids: [lanc.corpo.id] });
      assert.equal((await chamar('DELETE', '/plataforma/ia', master)).status, 204);
      assert.equal((await enviar('%PDF-1.4 boleto')).status, 409);
    } finally {
      gemini.close();
      Object.assign(env, antes);
    }
  });

  await passo('ERP: minha conta — consulta e altera só o próprio cadastro; e-mail e senha pedem a senha atual', async () => {
    const eu = await chamar('GET', '/minha-conta', tokA);
    assert.equal(eu.status, 200, JSON.stringify(eu.corpo));
    assert.equal(eu.corpo.usuario, 'adm.a');
    assert.ok(!('senhaHash' in eu.corpo), 'nada de senha na resposta');
    assert.equal((await chamar('PUT', '/minha-conta/nome', tokA, { nome: 'Admin A Renomeado' })).corpo.nome, 'Admin A Renomeado');
    assert.equal((await chamar('PUT', '/minha-conta/celular', tokA, { celular: '(73) 99999-0000' })).corpo.celular, '(73) 99999-0000');
    assert.equal((await chamar('PUT', '/minha-conta/celular', tokA, { celular: '123' })).status, 400);

    const senhaErrada = await chamar('PUT', '/minha-conta/email', tokA, { email: 'novo@a.com', senhaAtual: 'errada' });
    assert.equal(senhaErrada.status, 400, 'senha errada não é 401 (não encerra a sessão)');
    assert.ok(senhaErrada.corpo.campos.senhaAtual);
    const emUso = await chamar('PUT', '/minha-conta/email', tokA, { email: 'admin@b.com', senhaAtual: 'trocada123' });
    assert.equal(emUso.status, 409);
    assert.ok(emUso.corpo.campos.email);
    assert.equal((await chamar('PUT', '/minha-conta/email', tokA, { email: 'Novo@A.com', senhaAtual: 'trocada123' })).corpo.email, 'novo@a.com');

    assert.equal((await chamar('PUT', '/minha-conta/senha', tokA, { senhaAtual: 'errada', novaSenha: 'nova12345' })).status, 400);
    assert.equal((await chamar('PUT', '/minha-conta/senha', tokA, { senhaAtual: 'trocada123', novaSenha: '123' })).status, 400);
    assert.equal((await chamar('PUT', '/minha-conta/senha', tokA, { senhaAtual: 'trocada123', novaSenha: 'nova12345' })).status, 204);
    assert.equal((await chamar('POST', '/auth/login', undefined, { usuario: 'adm.a', senha: 'nova12345' })).status, 200);
    assert.equal((await chamar('POST', '/auth/login', undefined, { usuario: 'adm.a', senha: 'trocada123' })).status, 401);
    assert.equal((await chamar('GET', '/minha-conta', master)).status, 403, 'token do adm não acessa');

    // Volta ao estado anterior para os próximos passos
    await chamar('PUT', '/minha-conta/email', tokA, { email: 'admin@a.com', senhaAtual: 'nova12345' });
    await chamar('PUT', '/minha-conta/nome', tokA, { nome: 'Admin Empresa A' });
  });

  type Log = { acao: string; entidade: string; registroDescricao: string; usuarioNome: string; usuarioLogin: string; tenantNome: string; tenantId: string | null; antes: Record<string, unknown> | null; depois: Record<string, unknown> | null };
  await passo('logs: quem fez o quê, com antes × depois; senha nunca aparece; só master lê', async () => {
    const r = await chamar('GET', '/plataforma/logs?limite=500', master);
    assert.equal(r.status, 200, JSON.stringify(r.corpo));
    const logs: Log[] = r.corpo.itens;
    assert.equal(r.corpo.total, logs.length);
    const inclusao = logs.find((l) => l.acao === 'inclusao' && l.entidade === 'tenants' && l.registroDescricao === 'Empresa A')!;
    assert.ok(inclusao, 'inclusão do tenant');
    assert.equal(inclusao.usuarioNome, 'Administrador');
    assert.equal(inclusao.depois!.situacao, 'ativo');
    assert.equal(inclusao.antes, null);
    const suspensao = logs.find((l) => l.acao === 'alteracao' && l.entidade === 'tenants' && l.depois?.situacao === 'suspenso')!;
    assert.ok(suspensao, 'alteração de situação');
    assert.equal(suspensao.usuarioLogin, 'operador.1');
    assert.deepEqual(suspensao.antes, { situacao: 'ativo' }, 'só o campo alterado');
    assert.equal(suspensao.tenantNome, 'Empresa A');
    assert.ok(logs.some((l) => l.acao === 'inclusao' && l.entidade === 'usuarios' && l.registroDescricao === 'Admin Empresa A'), 'inclusão do administrador do tenant');
    assert.ok(logs.some((l) => l.acao === 'login' && l.usuarioLogin === 'admin'), 'login');
    assert.ok(logs.some((l) => l.acao === 'login_falhou' && l.usuarioLogin === 'admin'), 'login com senha errada');
    const troca = logs.find((l) => l.acao === 'alteracao' && l.entidade === 'usuarios_plataforma' && l.depois?.senha === 'alterada')!;
    assert.ok(troca, 'troca de senha pelo "Esqueci minha senha"');
    assert.equal(troca.usuarioLogin, 'operador.1', 'autor = o próprio usuário');
    const texto = JSON.stringify(r.corpo);
    assert.ok(!texto.includes('scrypt$') && !texto.includes('senha_hash') && !texto.includes('reset_senha'), 'nada de senha/token no log');
    assert.ok(!logs.some((l) => l.entidade === 'usuarios' && l.acao === 'alteracao' && l.depois?.senha), 'troca de senha do ERP fica no escopo do ERP');

    const filtrado = await chamar('GET', '/plataforma/logs?acao=alteracao&entidade=tenants&busca=empresa%20a', master);
    assert.ok(filtrado.corpo.itens.length >= 2 && filtrado.corpo.itens.every((l: Log) => l.acao === 'alteracao' && l.entidade === 'tenants'));
    assert.equal((await chamar('GET', '/plataforma/logs', operador)).status, 403);
  });

  await passo('logs do ERP: cada empresa vê só os dela (auditoria em Mais configurações)', async () => {
    const r = await chamar('GET', '/logs?limite=500', tokA);
    assert.equal(r.status, 200, JSON.stringify(r.corpo));
    const logs: Log[] = r.corpo.itens;
    assert.ok(logs.length > 0);
    assert.ok(logs.every((l) => l.tenantId === tenantA), 'só da empresa A');
    assert.ok(logs.some((l) => l.entidade === 'lancamentos' && l.acao === 'inclusao'), 'inclusão de lançamento');
    assert.ok(logs.some((l) => l.entidade === 'pessoas'), 'cadastros');
    assert.ok(!JSON.stringify(r.corpo).includes('scrypt$'), 'nada de senha');
    const b = await chamar('GET', '/logs?limite=500', tokB);
    assert.ok(b.corpo.itens.every((l: Log) => l.tenantId !== tenantA), 'empresa B não vê os da A');
    const filtro = await chamar('GET', '/logs?entidade=lancamentos,lancamento_parcelas&acao=inclusao', tokA);
    assert.ok(filtro.corpo.itens.length > 0 && filtro.corpo.itens.every((l: Log) => ['lancamentos', 'lancamento_parcelas'].includes(l.entidade) && l.acao === 'inclusao'));
    assert.ok([401, 403].includes((await chamar('GET', '/logs', master)).status), 'token do adm não serve no ERP');
  });

  /* ---------- Cora (boletos) ---------- */
  // Precisa dos certificados de teste (CA, servidor e cliente) em TESTE_CORA_DIR e NODE_EXTRA_CA_CERTS=<dir>/ca.pem
  const dirCora = process.env.TESTE_CORA_DIR;
  if (!dirCora) console.log('… Cora: pulado (defina TESTE_CORA_DIR com os certificados de teste)');
  else {
    const fs = await import('node:fs');
    const { createServer: criarHttps } = await import('node:https');
    const ler = (n: string) => fs.readFileSync(`${dirCora}/${n}`, 'utf8');
    const faturas: { corpo: Record<string, any>; idempotencia: string }[] = [];
    let tokensEmitidos = 0;
    // Situação de cada fatura na Cora falsa (o teste muda para simular pagamento/atraso)
    const situacaoFatura: Record<string, { status: string; total_paid?: number; occurrence_date?: string }> = {};
    const endpoints: { id: string; url: string; resource: string; trigger: string }[] = [];
    // Cora falsa: exige certificado de cliente (mTLS) e Bearer nas faturas
    const cora = criarHttps({ key: ler('servidor.key'), cert: ler('servidor.pem'), ca: ler('ca.pem'), requestCert: true, rejectUnauthorized: true }, (req, res) => {
      const partes: Buffer[] = [];
      req.on('data', (p: Buffer) => partes.push(p)).on('end', () => {
        const corpo = Buffer.concat(partes).toString('utf8');
        res.setHeader('content-type', 'application/json');
        if (req.url === '/token') {
          const p = new URLSearchParams(corpo);
          if (p.get('client_id') !== 'cliente-teste') return void res.writeHead(401).end(JSON.stringify({ error: 'invalid_client' }));
          tokensEmitidos++;
          return void res.end(JSON.stringify({ access_token: 'tok-1', expires_in: 86400, token_type: 'Bearer' }));
        }
        if (req.url === '/v2/invoices' && req.headers.authorization === 'Bearer tok-1') {
          const json = JSON.parse(corpo);
          faturas.push({ corpo: json, idempotencia: String(req.headers['idempotency-key']) });
          return void res.end(
            JSON.stringify({
              id: `inv_${faturas.length}`,
              status: 'OPEN',
              payment_options: { bank_slip: { url: 'https://boleto/pdf', digitable: '00190000090321583700012584580174791420000002000' } },
              pix: { emv: '000201pix' },
            }),
          );
        }
        if (req.headers.authorization !== 'Bearer tok-1') return void res.writeHead(401).end('{}');
        const fatura = /^\/v2\/invoices\/(inv_\d+)$/.exec(req.url ?? '');
        if (req.method === 'GET' && fatura) {
          const f = situacaoFatura[fatura[1]] ?? { status: 'OPEN' };
          return void res.end(JSON.stringify({ id: fatura[1], total_paid: 0, occurrence_date: null, ...f }));
        }
        if (req.url === '/v2/invoices/pay' && req.method === 'POST') {
          if (!req.headers['idempotency-key']) return void res.writeHead(400).end('{}');
          const { id } = JSON.parse(corpo);
          situacaoFatura[id] = { status: 'PAID', total_paid: 1000, occurrence_date: '2026-10-14' };
          return void res.end(JSON.stringify({ id, status: 'IN_PAYMENT' }));
        }
        if (req.url === '/endpoints' && req.method === 'POST') {
          const e = { id: `end_${endpoints.length + 1}`, ...JSON.parse(corpo) };
          endpoints.push(e);
          return void res.end(JSON.stringify({ ...e, active: true }));
        }
        const fim = /^\/endpoints\/(end_\d+)$/.exec(req.url ?? '');
        if (req.method === 'DELETE' && fim) {
          const i = endpoints.findIndex((e) => e.id === fim[1]);
          if (i >= 0) endpoints.splice(i, 1);
          return void res.writeHead(204).end();
        }
        res.writeHead(404).end('{}');
      });
    });
    await new Promise<void>((r) => cora.listen(0, '127.0.0.1', r));
    const coraOriginal = env.CORA_URL;
    env.CORA_URL = `https://127.0.0.1:${(cora.address() as AddressInfo).port}`;
    try {
      await passo('Cora: credenciais (só master; par certificado × chave conferido; chave nunca volta)', async () => {
        assert.equal((await chamar('GET', '/plataforma/cora', master)).corpo.configurado, false);
        assert.equal((await chamar('GET', '/plataforma/tenants/disponivel', operador)).corpo.disponivel, false);
        const base = { ambiente: 'stage', clientId: 'cliente-teste', multaPercentual: 2, jurosMensal: 1 };
        assert.equal((await chamar('PUT', '/plataforma/cora', operador, { ...base, certificado: ler('cliente.pem'), chavePrivada: ler('cliente.key') })).status, 403);
        const errada = await chamar('PUT', '/plataforma/cora', master, { ...base, certificado: ler('cliente.pem'), chavePrivada: ler('outra.key') });
        assert.equal(errada.status, 400);
        assert.ok(errada.corpo.campos.chavePrivada, 'chave de outro certificado');
        assert.equal((await chamar('PUT', '/plataforma/cora', master, { ...base, certificado: 'x', chavePrivada: ler('cliente.key') })).status, 400);
        const ok = await chamar('PUT', '/plataforma/cora', master, { ...base, certificado: ler('cliente.pem'), chavePrivada: ler('cliente.key') });
        assert.equal(ok.status, 200, JSON.stringify(ok.corpo));
        assert.equal(ok.corpo.certificado.assunto, 'Rino Teste Cora');
        assert.ok(!JSON.stringify(ok.corpo).includes('PRIVATE KEY'), 'a chave não volta');
        // No banco a chave fica cifrada
        const { comPlataforma } = await import('../db/contexto.js');
        const gravado = await comPlataforma(undefined, (trx) => trx.selectFrom('integracaoCora').select('chavePrivadaCifrada').executeTakeFirstOrThrow());
        assert.ok(gravado.chavePrivadaCifrada.startsWith('v1:') && !gravado.chavePrivadaCifrada.includes('PRIVATE'));
        // Alterar só a multa mantém certificado e chave
        assert.equal((await chamar('PUT', '/plataforma/cora', master, { ...base, multaPercentual: 3 })).corpo.multaPercentual, 3);
        assert.equal((await chamar('POST', '/plataforma/cora/testar', master)).status, 200);
        const logs = (await chamar('GET', '/plataforma/logs?entidade=integracao_cora', master)).corpo.itens;
        assert.ok(logs.length >= 2 && !JSON.stringify(logs).includes('PRIVATE'), 'log sem segredo');
      });

      await passo('Cora: emite boleto do cliente (mTLS + token em cache) e registra a cobrança', async () => {
        assert.equal((await chamar('GET', '/plataforma/tenants/disponivel', operador)).corpo.disponivel, true);
        const amanha = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
        const { comPlataforma } = await import('../db/contexto.js');
        await comPlataforma(undefined, (trx) => trx.updateTable('tenants').set({ numero: '', bairro: '' }).where('id', '=', tenantA).execute());
        const semEndereco = await chamar('POST', `/plataforma/tenants/${tenantA}/cobrancas`, master, { vencimento: amanha, valor: 50 });
        assert.equal(semEndereco.status, 400);
        assert.match(semEndereco.corpo.erro, /complete o endereço do cliente: número, bairro/);
        await comPlataforma(undefined, (trx) =>
          trx.updateTable('tenants').set({ cep: '45650000', logradouro: 'Rua A', numero: '10', bairro: 'Centro', cidade: 'Ilhéus', uf: 'BA' }).where('id', '=', tenantA).execute(),
        );
        assert.equal((await chamar('POST', `/plataforma/tenants/${tenantA}/cobrancas`, master, { vencimento: '2020-01-01', valor: 50 })).status, 400);
        assert.equal((await chamar('POST', `/plataforma/tenants/${tenantA}/cobrancas`, master, { vencimento: amanha, valor: 4.99 })).status, 400);
        const r = await chamar('POST', `/plataforma/tenants/${tenantA}/cobrancas`, operador, { vencimento: amanha, valor: 149.9 });
        assert.equal(r.status, 201, JSON.stringify(r.corpo));
        assert.equal(r.corpo.situacao, 'aberto');
        assert.equal(r.corpo.urlBoleto, 'https://boleto/pdf');
        assert.equal(r.corpo.codigo, 1, 'sequência própria do cliente');
        const f = faturas.at(-1)!;
        assert.equal(f.corpo.services[0].amount, 14990, 'centavos');
        assert.equal(f.corpo.customer.document.identity, '11222333000181');
        assert.equal(f.corpo.customer.document.type, 'CNPJ');
        assert.equal(f.corpo.payment_terms.fine.rate, 3);
        assert.deepEqual(f.corpo.payment_forms, ['BANK_SLIP', 'PIX']);
        assert.equal(f.idempotencia, r.corpo.id, 'Idempotency-Key = id da cobrança');
        await chamar('POST', `/plataforma/tenants/${tenantA}/cobrancas`, master, { vencimento: amanha, valor: 10 });
        assert.equal(tokensEmitidos, 1, 'token reaproveitado');
        assert.equal((await chamar('GET', `/plataforma/tenants/${tenantA}/cobrancas`, master)).corpo.length, 2);
      });

      await passo('Cora: webhook atualiza a situação consultando a Cora (segredo na URL; aviso sem corpo)', async () => {
        const semUrl = await chamar('POST', '/plataforma/cora/webhook', master);
        assert.equal(semUrl.status, 503, 'sem API_URL_PUBLICA');
        const urlOriginal = env.API_URL_PUBLICA;
        env.API_URL_PUBLICA = 'https://api.exemplo.test';
        try {
          assert.equal((await chamar('POST', '/plataforma/cora/webhook', operador)).status, 403);
          const ativo = await chamar('POST', '/plataforma/cora/webhook', master);
          assert.equal(ativo.status, 200, JSON.stringify(ativo.corpo));
          assert.equal(ativo.corpo.webhook.ativo, true);
          assert.equal(endpoints.length, 1);
          assert.equal(endpoints[0].resource, 'invoice');
          const segredo = endpoints[0].url.split('/').at(-1)!;
          assert.ok(endpoints[0].url.startsWith('https://api.exemplo.test/api/webhooks/cora/') && segredo.length >= 30);
          assert.ok(!JSON.stringify(ativo.corpo).includes(segredo), 'o segredo não volta para a tela');

          const aviso = (seg: string, evento: string, recurso: string) =>
            fetch(`${base}/webhooks/cora/${seg}`, { method: 'POST', headers: { 'webhook-event-type': evento, 'webhook-resource-id': recurso } });
          assert.equal((await aviso('segredo-errado', 'invoice.paid', 'inv_1')).status, 404);

          // Pago na Cora: o aviso só diz "mudou"; a API consulta e grava o que a Cora responde
          situacaoFatura.inv_1 = { status: 'PAID', total_paid: 14990, occurrence_date: '2026-10-14' };
          const r = await aviso(segredo, 'invoice.paid', 'inv_1');
          assert.equal(r.status, 200);
          const lista = (await chamar('GET', `/plataforma/tenants/${tenantA}/cobrancas`, master)).corpo as { situacao: string; valorPago: number | null; pagoEm: string | null; codigo: number }[];
          const paga = lista.find((c) => c.codigo === 1)!;
          assert.equal(paga.situacao, 'pago');
          assert.equal(paga.valorPago, 149.9);
          assert.equal(paga.pagoEm, '2026-10-14');
          // Boleto que não é do sistema: aceito e ignorado
          assert.equal((await aviso(segredo, 'invoice.paid', 'inv_999')).status, 200);

          // "Atualizar situação" (sem webhook): consulta os pendentes
          situacaoFatura.inv_2 = { status: 'LATE' };
          const atual = await chamar('POST', `/plataforma/tenants/${tenantA}/cobrancas/atualizar`, operador);
          assert.equal(atual.status, 200, JSON.stringify(atual.corpo));
          assert.equal(atual.corpo.find((c: { codigo: number }) => c.codigo === 2).situacao, 'atrasado');

          // Reativar troca o segredo e remove o endpoint anterior; desativar remove da Cora
          await chamar('POST', '/plataforma/cora/webhook', master);
          assert.equal(endpoints.length, 1);
          assert.notEqual(endpoints[0].url.split('/').at(-1), segredo);
          assert.equal((await aviso(segredo, 'invoice.paid', 'inv_1')).status, 404, 'segredo antigo deixa de valer');
          const fora = await chamar('DELETE', '/plataforma/cora/webhook', master);
          assert.equal(fora.corpo.webhook.ativo, false);
          assert.equal(endpoints.length, 0);
        } finally {
          env.API_URL_PUBLICA = urlOriginal;
        }
      });

      await passo('Cora: simular pagamento (só stage) pelo adm e pelo ERP do próprio cliente', async () => {
        const lista = (await chamar('GET', `/plataforma/tenants/${tenantA}/cobrancas`, master)).corpo as { id: string; codigo: number; situacao: string }[];
        const paga = lista.find((c) => c.codigo === 1)!;
        const pendente = lista.find((c) => c.codigo === 2)!;
        assert.equal((await chamar('POST', `/plataforma/tenants/${tenantA}/cobrancas/${paga.id}/simular-pagamento`, master)).status, 400, 'já paga');
        // Outra empresa não alcança a cobrança de A (RLS)
        const tokB = (await chamar('POST', '/auth/login', undefined, { usuario: 'adm.b', senha: senhas.b })).corpo.token;
        assert.equal((await chamar('POST', `/plano/cobrancas/${pendente.id}/simular-pagamento`, tokB)).status, 404);
        // Janela do Pix: consulta a situação (do próprio cliente; outra empresa não vê)
        assert.equal((await chamar('GET', `/plano/cobrancas/${pendente.id}/situacao`, tokA)).corpo.situacao, 'atrasado');
        assert.equal((await chamar('GET', `/plano/cobrancas/${pendente.id}/situacao`, tokB)).status, 404);
        assert.equal((await chamar('GET', `/plataforma/tenants/${tenantA}/cobrancas/${pendente.id}/situacao`, operador)).corpo.situacao, 'atrasado');
        const r = await chamar('POST', `/plano/cobrancas/${pendente.id}/simular-pagamento`, tokA);
        assert.equal(r.status, 200, JSON.stringify(r.corpo));
        assert.equal(r.corpo.liquidado, true, 'espera a Cora liquidar');
        assert.equal((await chamar('GET', `/plano/cobrancas/${pendente.id}/situacao`, tokA)).corpo.situacao, 'pago');
        const doErp = (await chamar('GET', '/plano/cobrancas', tokA)).corpo as { codigo: number; situacao: string; ambiente: string }[];
        assert.equal(doErp.find((c) => c.codigo === 2)!.situacao, 'pago');
        assert.equal(doErp[0].ambiente, 'stage');
      });

      await passo('Cora: client_id errado → erro claro; remover credenciais', async () => {
        await chamar('PUT', '/plataforma/cora', master, { ambiente: 'stage', clientId: 'outro', multaPercentual: 2, jurosMensal: 1 });
        const r = await chamar('POST', '/plataforma/cora/testar', master);
        assert.equal(r.status, 502);
        assert.match(r.corpo.erro, /HTTP 401/);
        assert.equal((await chamar('DELETE', '/plataforma/cora', master)).status, 204);
        assert.equal((await chamar('POST', `/plataforma/tenants/${tenantA}/cobrancas`, master, { vencimento: '2099-01-01', valor: 10 })).status, 503);
      });
    } finally {
      cora.close();
      env.CORA_URL = coraOriginal;
    }
  }

  /* ---------- Versões de apps (R2) ---------- */
  const r2Original = { ...env };
  const semR2 = () => Object.assign(env, { R2_ACCOUNT_ID: '', R2_ACCESS_KEY_ID: '', R2_SECRET_ACCESS_KEY: '', R2_BUCKET: '', R2_URL_PUBLICA: '', R2_ENDPOINT: '' });
  semR2();
  const enviar = (projetoId: string, nome: string, conteudo: string, token = master) =>
    fetch(`${base}/plataforma/versoes/projetos/${projetoId}/arquivos?nome=${encodeURIComponent(nome)}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
      body: conteudo,
    }).then(async (r) => ({ status: r.status, corpo: await r.json().catch(() => null) }));
  const yml = (versao: string, exe = `App-Setup-${versao}.exe`) =>
    `version: ${versao}\nfiles:\n  - url: ${exe}\n    sha512: abc\n    size: 11\npath: ${exe}\nsha512: abc\nreleaseDate: '2026-10-09T04:05:00.000Z'\n`;

  let fiscalId = '';
  await passo('versões: sem R2 configurado cria projeto, mas não publica; operador não acessa', async () => {
    assert.equal((await chamar('GET', '/plataforma/versoes/r2', master)).corpo.configurado, false);
    const r = await chamar('POST', '/plataforma/versoes/projetos', master, { nome: 'Atualização Fiscal', pasta: 'Atualizacao-Fiscal' });
    assert.equal(r.status, 201, JSON.stringify(r.corpo));
    assert.equal(r.corpo.projeto.pasta, 'atualizacao-fiscal');
    assert.equal(r.corpo.importada, null);
    fiscalId = r.corpo.projeto.id;
    assert.equal((await chamar('POST', '/plataforma/versoes/projetos', master, { nome: 'Outro', pasta: 'atualizacao-fiscal' })).status, 409);
    assert.equal((await chamar('POST', '/plataforma/versoes/projetos', master, { nome: 'X', pasta: 'com espaço' })).status, 400);
    assert.equal((await enviar(fiscalId, 'App.exe', 'x')).status, 503);
    assert.equal((await chamar('GET', '/plataforma/versoes/projetos', operador)).status, 403);
    assert.equal((await enviar(fiscalId, 'App.exe', 'x', operador)).status, 403);
  });

  // R2 falso em memória: API S3 (PUT/HEAD/list) em /s3/<bucket>/<chave> e leitura pública em /pub/<chave>
  const { createServer } = await import('node:http');
  const objetos = new Map<string, string>();
  const s3 = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    const caminho = decodeURIComponent(url.pathname);
    if (caminho.startsWith('/pub/')) {
      const o = objetos.get(caminho.slice(5));
      res.writeHead(o === undefined ? 404 : 200).end(o ?? '');
      return;
    }
    const chave = caminho.replace(/^\/s3\/teste\/?/, '');
    if (!req.headers.authorization?.startsWith('AWS4-HMAC-SHA256')) return void res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>');
    if (req.method === 'GET' && !chave) return void res.writeHead(200).end('<ListBucketResult/>');
    if (req.method === 'HEAD') return void res.writeHead(objetos.has(chave) ? 200 : 404).end();
    // Pasta "proibida/": simula o R2 recusando a gravação (token sem permissão)
    if (req.method === 'PUT' && chave.startsWith('proibida/')) return void res.writeHead(403).end('<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>');
    if (req.method === 'PUT') {
      const partes: Buffer[] = [];
      req.on('data', (p: Buffer) => partes.push(p)).on('end', () => {
        objetos.set(chave, Buffer.concat(partes).toString('utf8'));
        res.writeHead(200).end();
      });
      return;
    }
    res.writeHead(400).end();
  }).listen(0);
  await new Promise((r) => s3.once('listening', r));
  const portaS3 = (s3.address() as AddressInfo).port;
  Object.assign(env, {
    R2_ACCESS_KEY_ID: 'k',
    R2_SECRET_ACCESS_KEY: 's',
    R2_BUCKET: 'teste',
    R2_ENDPOINT: `http://127.0.0.1:${portaS3}/s3`,
    R2_URL_PUBLICA: `http://127.0.0.1:${portaS3}/pub`,
  });

  try {
    await passo('versões: conexão e importação do que já estava publicado na pasta', async () => {
      assert.equal((await chamar('GET', '/plataforma/versoes/r2', master)).corpo.configurado, true);
      assert.equal((await chamar('POST', '/plataforma/versoes/r2/testar', master)).status, 200);
      objetos.set('legado/latest.yml', `${yml('1.0.3')}releaseNotes: |-\n  Correção A\n  Correção B\n`);
      const r = await chamar('POST', '/plataforma/versoes/projetos', master, { nome: 'Legado', pasta: 'legado' });
      assert.equal(r.status, 201, JSON.stringify(r.corpo));
      assert.equal(r.corpo.importada, '1.0.3');
      assert.equal(r.corpo.projeto.versaoAtual, '1.0.3');
      assert.equal(r.corpo.projeto.versoes[0].notas, 'Correção A\nCorreção B');
      assert.deepEqual(r.corpo.projeto.versoes[0].arquivos, [{ nome: 'App-Setup-1.0.3.exe', tamanho: 11 }]);
      // A pasta do projeto é criada no bucket (objeto "pasta/") e conferida
      assert.equal(r.corpo.pastaCriada, true);
      assert.ok(objetos.has('legado/'), 'pasta criada no bucket');
      // Se o R2 recusar a criação da pasta, o projeto não é criado
      const recusada = await chamar('POST', '/plataforma/versoes/projetos', master, { nome: 'Sem permissão', pasta: 'proibida' });
      assert.equal(recusada.status, 502, JSON.stringify(recusada.corpo));
      assert.match(recusada.corpo.erro, /pasta proibida\/ no bucket/);
      assert.ok(!((await chamar('GET', '/plataforma/versoes/projetos', master)).corpo as { pasta: string }[]).some((x) => x.pasta === 'proibida'), 'projeto não ficou gravado');
    });

    await passo('versões: envia instaladores, publica, recusa versão menor/repetida/sem instalador e volta versão', async () => {
      assert.equal((await enviar(fiscalId, 'latest.yml', 'x')).status, 400, 'latest.yml só pela publicação');
      assert.equal((await enviar(fiscalId, '../fora.exe', 'x')).status, 400);
      assert.equal((await enviar(fiscalId, 'App-Setup-1.0.0.exe', 'instalador')).status, 200);
      assert.equal(objetos.get('atualizacao-fiscal/App-Setup-1.0.0.exe'), 'instalador');

      const arquivos = [{ nome: 'App-Setup-1.0.0.exe', tamanho: 10 }];
      const p1 = await chamar('POST', `/plataforma/versoes/projetos/${fiscalId}/versoes`, master, { latestYml: yml('1.0.0'), notas: 'Primeira versão', arquivos });
      assert.equal(p1.status, 201, JSON.stringify(p1.corpo));
      assert.equal(p1.corpo.versaoAtual, '1.0.0');
      assert.match(objetos.get('atualizacao-fiscal/latest.yml')!, /releaseNotes: \|-\n {2}Primeira versão/);
      assert.equal(p1.corpo.versoes[0].publicadaPor, 'Administrador');

      const repetida = await chamar('POST', `/plataforma/versoes/projetos/${fiscalId}/versoes`, master, { latestYml: yml('1.0.0'), arquivos });
      assert.equal(repetida.status, 409);
      const menor = await chamar('POST', `/plataforma/versoes/projetos/${fiscalId}/versoes`, master, { latestYml: yml('0.9.0'), arquivos });
      assert.equal(menor.status, 400);
      const semExe = await chamar('POST', `/plataforma/versoes/projetos/${fiscalId}/versoes`, master, { latestYml: yml('1.0.1'), arquivos });
      assert.equal(semExe.status, 400);
      assert.match(semExe.corpo.erro, /Falta App-Setup-1\.0\.1\.exe/);
      assert.equal((await chamar('POST', `/plataforma/versoes/projetos/${fiscalId}/versoes`, master, { latestYml: 'sem versão', arquivos })).status, 400);

      await enviar(fiscalId, 'App-Setup-1.0.1.exe', 'instalador 2');
      const p2 = await chamar('POST', `/plataforma/versoes/projetos/${fiscalId}/versoes`, master, { latestYml: yml('1.0.1'), notas: '', arquivos });
      assert.equal(p2.status, 201, JSON.stringify(p2.corpo));
      assert.equal(p2.corpo.versoes.length, 2);
      assert.equal((await chamar('GET', `/plataforma/versoes/projetos/${fiscalId}/publicado`, master)).corpo.versao, '1.0.1');

      const v100 = p2.corpo.versoes.find((v: { versao: string }) => v.versao === '1.0.0');
      const volta = await chamar('POST', `/plataforma/versoes/projetos/${fiscalId}/versoes/${v100.id}/atual`, master);
      assert.equal(volta.status, 200, JSON.stringify(volta.corpo));
      assert.equal(volta.corpo.versaoAtual, '1.0.0');
      assert.match(objetos.get('atualizacao-fiscal/latest.yml')!, /^version: 1\.0\.0/);
      assert.equal((await chamar('GET', `/plataforma/versoes/projetos/${fiscalId}/publicado`, master)).corpo.versao, '1.0.0');

      const lista = await chamar('GET', '/plataforma/versoes/projetos', master);
      const fiscal = lista.corpo.find((p: { id: string }) => p.id === fiscalId);
      assert.equal(fiscal.totalVersoes, 2);
      assert.ok(fiscal.ultimaPublicacao);

      const logs = (await chamar('GET', '/plataforma/logs?entidade=app_projetos&acao=alteracao', master)).corpo.itens as Log[];
      assert.ok(logs.some((l) => l.depois?.versaoAtual === '1.0.0' && l.antes?.versaoAtual === '1.0.1'), 'troca de versão no log');
    });

    await passo('versões: excluir projeto remove o histórico e mantém os arquivos no bucket', async () => {
      assert.equal((await chamar('DELETE', `/plataforma/versoes/projetos/${fiscalId}`, master)).status, 204);
      assert.equal((await chamar('GET', `/plataforma/versoes/projetos/${fiscalId}`, master)).status, 404);
      assert.ok(objetos.has('atualizacao-fiscal/latest.yml'));
    });
  } finally {
    s3.close();
    Object.assign(env, r2Original);
  }

  await passo('integrações: InfinitePay (só o administrador; chave cifrada que não volta; link de teste na API simulada)', async () => {
    // InfinitePay simulada: guarda o que chegou e responde como a documentação descreve
    const { createServer: criarHttp } = await import('node:http');
    const pedidos: { caminho: string; chave: string | undefined; corpo: Record<string, unknown> }[] = [];
    const infinite = criarHttp((req, res) => {
      let texto = '';
      req.on('data', (p) => (texto += p));
      req.on('end', () => {
        const corpo = JSON.parse(texto || '{}') as Record<string, unknown>;
        const chave = req.headers['x-api-key'] as string | undefined;
        pedidos.push({ caminho: req.url ?? '', chave, corpo });
        const responder = (status: number, c: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(c));
        if (corpo.handle === 'desligada') return responder(400, { error: 'external_checkout_not_enabled' });
        if (chave === 'inchk_de_outra_conta') return responder(403, { message: 'forbidden' });
        responder(200, { url: `https://checkout.infinitepay.io/${String(corpo.handle)}?lenc=teste` });
      });
    }).listen(0);
    await new Promise((r) => infinite.once('listening', r));
    const urlOriginal = env.INFINITEPAY_URL;
    env.INFINITEPAY_URL = `http://127.0.0.1:${(infinite.address() as AddressInfo).port}`;
    try {
      assert.deepEqual((await chamar('GET', '/integracoes', tokA)).corpo, [], 'nada instalado');
      assert.equal((await chamar('GET', '/integracoes/infinitepay', tokA)).corpo.instalada, false);

      // Só o administrador configura (os demais só veem): usuário comum na empresa B (a A já está no limite do plano)
      const perfilB = (await chamar('POST', '/usuarios/perfis', tokB, { nome: 'Caixa B', permissoes: ['vendas.vendas'] })).corpo;
      const criadoB = await chamar('POST', '/usuarios', tokB, { nome: 'Caixa B', usuario: 'caixa.b', email: 'caixa@b.com', perfilAcessoId: perfilB.id });
      assert.equal(criadoB.status, 201, JSON.stringify(criadoB.corpo));
      const tokComum = (await chamar('POST', '/auth/login', undefined, { usuario: 'caixa.b', senha: senhaDoUltimoEmail() })).corpo.token as string;
      assert.equal((await chamar('PUT', '/integracoes/infinitepay', tokComum, { handle: 'minhaloja' })).status, 403, 'usuário comum não configura');
      assert.equal((await chamar('POST', '/integracoes/infinitepay/testar', tokComum, { handle: 'minhaloja' })).status, 403, 'nem testa');
      assert.equal((await chamar('GET', '/integracoes/infinitepay', tokComum)).status, 200, 'mas vê');

      // Validações: InfiniteTag sem espaços, opções do link só com a chave, a chave começa com inchk_
      assert.equal((await chamar('PUT', '/integracoes/infinitepay', tokA, { handle: 'minha loja' })).status, 400);
      const semChave = await chamar('PUT', '/integracoes/infinitepay', tokA, { handle: 'minhaloja', parcelasSemJuros: 3, descontoPix: 5 });
      assert.equal(semChave.status, 400);
      assert.deepEqual(Object.keys(semChave.corpo.campos).sort(), ['descontoPix', 'parcelasSemJuros']);
      assert.equal((await chamar('PUT', '/integracoes/infinitepay', tokA, { handle: 'minhaloja', chave: 'abc123' })).status, 400, 'chave sem inchk_');

      // Instala com a chave: ela é gravada cifrada e não volta (só o final)
      const opcoes = { parcelasSemJuros: 3, descontoPix: 5, validadeMinutos: 30, pagamentoUnico: true, redirectUrl: 'https://loja.com/obrigado' };
      const salva = await chamar('PUT', '/integracoes/infinitepay', tokA, { handle: '$minhaloja', chave: 'inchk_segredo_1234', ...opcoes });
      assert.equal(salva.status, 200, JSON.stringify(salva.corpo));
      assert.equal(salva.corpo.handle, 'minhaloja', 'o $ sai');
      assert.equal(salva.corpo.chaveConfigurada, true);
      assert.equal(salva.corpo.chaveFinal, '1234');
      assert.ok(!JSON.stringify(salva.corpo).includes('inchk_segredo'), 'a chave não volta');
      const { comPlataforma } = await import('../db/contexto.js');
      const { sql } = await import('kysely');
      const gravado = await comPlataforma(undefined, async (trx) => (await sql<{ s: string }>`select segredo_cifrado as s from integracoes where app = 'infinitepay'`.execute(trx)).rows);
      assert.ok(gravado.length === 1 && gravado[0].s.startsWith('v1:') && !gravado[0].s.includes('inchk_'), 'cifrada no banco');
      assert.deepEqual((await chamar('GET', '/integracoes', tokA)).corpo, [{ app: 'infinitepay', ativo: true }]);
      assert.deepEqual((await chamar('GET', '/integracoes', tokB)).corpo, [], 'outra empresa não vê');
      assert.equal((await chamar('GET', '/integracoes/infinitepay', tokB)).corpo.instalada, false);

      // Link de teste: R$ 1,00 com a InfiniteTag, a chave salva no cabeçalho e as opções (vale 1 hora, um pagamento só)
      const teste = await chamar('POST', '/integracoes/infinitepay/testar', tokA, { handle: 'minhaloja', ...opcoes });
      assert.equal(teste.status, 200, JSON.stringify(teste.corpo));
      assert.deepEqual(teste.corpo, { url: 'https://checkout.infinitepay.io/minhaloja?lenc=teste', expira: true });
      const enviado = pedidos.at(-1)!;
      assert.equal(enviado.caminho, '/links');
      assert.equal(enviado.chave, 'inchk_segredo_1234', 'usa a chave salva');
      assert.equal(enviado.corpo.handle, 'minhaloja');
      assert.deepEqual(enviado.corpo.items, [{ description: 'Teste de integração - Rinocode ERP', price: 100, quantity: 1 }]);
      assert.equal(enviado.corpo.redirect_url, 'https://loja.com/obrigado');
      const op = enviado.corpo.options as { assured_installments: number; discounts: { pix: number }; valid_until: string; single_payment: boolean };
      assert.equal(op.assured_installments, 3);
      assert.deepEqual(op.discounts, { pix: 5 });
      assert.equal(op.single_payment, true);
      const minutos = (Date.parse(op.valid_until) - Date.now()) / 60_000;
      assert.ok(minutos > 55 && minutos <= 60, `link de teste vale 1 hora (${minutos})`);

      // Erros da InfinitePay em português
      const desligada = await chamar('POST', '/integracoes/infinitepay/testar', tokA, { handle: 'desligada' });
      assert.equal(desligada.status, 422);
      assert.match(desligada.corpo.erro, /Habilitar checkout integrado/);
      const outraConta = await chamar('POST', '/integracoes/infinitepay/testar', tokA, { handle: 'minhaloja', chave: 'inchk_de_outra_conta' });
      assert.equal(outraConta.status, 422);
      assert.match(outraConta.corpo.erro, /contas diferentes/);

      // Sem a chave (e desligada): as opções saem do link
      const semChaveSalva = await chamar('PUT', '/integracoes/infinitepay', tokA, { handle: 'minhaloja', removerChave: true, ativo: false });
      assert.equal(semChaveSalva.status, 200, JSON.stringify(semChaveSalva.corpo));
      assert.equal(semChaveSalva.corpo.chaveConfigurada, false);
      assert.equal(semChaveSalva.corpo.ativo, false);
      assert.equal((await chamar('POST', '/integracoes/infinitepay/testar', tokA, { handle: 'minhaloja' })).status, 200);
      assert.equal(pedidos.at(-1)!.chave, undefined);
      assert.equal(pedidos.at(-1)!.corpo.options, undefined);

      // Remover a integração
      assert.equal((await chamar('DELETE', '/integracoes/infinitepay', tokA)).status, 204);
      assert.equal((await chamar('GET', '/integracoes/infinitepay', tokA)).corpo.instalada, false);
      assert.deepEqual((await chamar('GET', '/integracoes', tokA)).corpo, []);
    } finally {
      infinite.close();
      env.INFINITEPAY_URL = urlOriginal;
    }
  });

  await passo('Pix com QR Code (Mercado Pago): token conferido na conta; cobrança com idempotência; pago, cancelado e expirado na consulta', async () => {
    // Mercado Pago simulado: /users/me, POST /v1/payments (idempotente pela chave), GET e PUT /v1/payments/:id
    const { createServer: criarHttp } = await import('node:http');
    type PagMp = { id: number; status: string; status_detail: string; date_approved: string | null; date_of_expiration: string };
    const pagamentos = new Map<number, PagMp>();
    const porChave = new Map<string, number>();
    const recebidos: { metodo: string; caminho: string; chave?: string; corpo: Record<string, unknown> }[] = [];
    let proximo = 1000;
    const mp = criarHttp((req, res) => {
      let texto = '';
      req.on('data', (p) => (texto += p));
      req.on('end', () => {
        const corpo = texto ? (JSON.parse(texto) as Record<string, unknown>) : {};
        recebidos.push({ metodo: req.method ?? '', caminho: req.url ?? '', chave: req.headers['x-idempotency-key'] as string | undefined, corpo });
        const responder = (status: number, c: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(c));
        if (req.headers.authorization !== 'Bearer APP_USR-token-valido-123456') return responder(401, { message: 'invalid access token', error: 'unauthorized', status: 401 });
        if (req.method === 'GET' && req.url === '/users/me') return responder(200, { id: 777, nickname: 'LOJATESTE', email: 'loja@mp.com', site_id: 'MLB' });
        const json = (p: PagMp) => ({
          ...p,
          point_of_interaction: { type: 'PIX', transaction_data: { qr_code: `00020126360014br.gov.bcb.pix0114teste${p.id}5204000053039865802BR6304ABCD`, qr_code_base64: 'iVBORw0KGgo=', ticket_url: 'https://mp/ticket' } },
        });
        if (req.method === 'POST' && req.url === '/v1/payments') {
          const chave = req.headers['x-idempotency-key'] as string | undefined;
          if (!chave) return responder(400, { message: 'X-Idempotency-Key required' });
          const existente = porChave.get(chave);
          if (existente) return responder(201, json(pagamentos.get(existente)!));
          const p: PagMp = { id: proximo++, status: 'pending', status_detail: 'pending_waiting_transfer', date_approved: null, date_of_expiration: String(corpo.date_of_expiration) };
          pagamentos.set(p.id, p);
          porChave.set(chave, p.id);
          return responder(201, json(p));
        }
        const m = /^\/v1\/payments\/(\d+)$/.exec(req.url ?? '');
        const p = m ? pagamentos.get(Number(m[1])) : undefined;
        if (!p) return responder(404, { message: 'Payment not found' });
        if (req.method === 'GET') return responder(200, json(p));
        if (req.method === 'PUT') {
          if (p.status !== 'pending') return responder(400, { message: 'The action requested is not valid for the current payment state', cause: [{ code: 2018 }] });
          p.status = 'cancelled';
          p.status_detail = 'by_collector';
          return responder(200, json(p));
        }
        responder(405, {});
      });
    }).listen(0);
    await new Promise((r) => mp.once('listening', r));
    const urlOriginal = env.MERCADOPAGO_URL;
    env.MERCADOPAGO_URL = `http://127.0.0.1:${(mp.address() as AddressInfo).port}`;
    try {
      const venda = '6f1c7c1e-1111-4a2b-9c3d-123456789abc';
      const semMp = await chamar('POST', '/pix/cobrancas', tokA, { valor: 10 });
      assert.equal(semMp.status, 409);
      assert.match(semMp.corpo.erro, /instale e ative o Mercado Pago/);

      // Configuração: o token é conferido na conta; e-mail do pagador obrigatório; validade mínima de 30 minutos
      const formas = (await chamar('GET', '/formas-pagamento', tokA)).corpo as { id: string; meioNfe: string }[];
      const pix = formas.find((f) => f.meioNfe === '17');
      assert.ok(pix, 'a empresa tem a forma Pix');
      const base = { emailPagador: 'caixa@loja.com', formaPagamentoId: pix!.id };
      assert.equal((await chamar('PUT', '/integracoes/mercadopago', tokA, { token: 'APP_USR-token-valido-123456', formaPagamentoId: pix!.id })).status, 400, 'sem e-mail do pagador');
      const semForma = await chamar('PUT', '/integracoes/mercadopago', tokA, { token: 'APP_USR-token-valido-123456', emailPagador: 'caixa@loja.com' });
      assert.equal(semForma.status, 400, 'sem a forma de pagamento da frente de caixa');
      assert.ok(semForma.corpo.campos.formaPagamentoId);
      assert.equal((await chamar('PUT', '/integracoes/mercadopago', tokA, { ...base, token: 'abc' })).status, 400, 'token sem APP_USR-');
      assert.equal((await chamar('PUT', '/integracoes/mercadopago', tokA, { ...base, token: 'APP_USR-token-valido-123456', validadeMinutos: 10 })).status, 400, 'menos de 30 minutos');
      const tokenRuim = await chamar('PUT', '/integracoes/mercadopago', tokA, { ...base, token: 'APP_USR-token-errado-123456' });
      assert.equal(tokenRuim.status, 422);
      assert.match(tokenRuim.corpo.erro, /recusou o Access Token/);
      const salva = await chamar('PUT', '/integracoes/mercadopago', tokA, { token: 'APP_USR-token-valido-123456', emailPagador: 'Caixa@Loja.com', formaPagamentoId: pix!.id, validadeMinutos: 30 });
      assert.equal(salva.status, 200, JSON.stringify(salva.corpo));
      assert.deepEqual(salva.corpo.conta, { id: '777', apelido: 'LOJATESTE', email: 'loja@mp.com', teste: false });
      assert.equal(salva.corpo.tokenFinal, '3456');
      assert.equal(salva.corpo.emailPagador, 'caixa@loja.com');
      assert.ok(!JSON.stringify(salva.corpo).includes('token-valido'), 'o token não volta');
      assert.equal((await chamar('POST', '/integracoes/mercadopago/testar', tokA, {})).corpo.conta.apelido, 'LOJATESTE', 'testa com o token salvo');
      assert.equal((await chamar('GET', '/integracoes/mercadopago', tokA)).corpo.formaPagamentoId, pix!.id, 'o PDV lê a forma que gera o QR');

      // Cobrança: gravada antes; vai ao Mercado Pago com a chave de idempotência = id dela
      const cob = await chamar('POST', '/pix/cobrancas', tokA, { valor: 25.5, referencia: venda, documento: '529.982.247-25' });
      assert.equal(cob.status, 201, JSON.stringify(cob.corpo));
      assert.equal(cob.corpo.situacao, 'pendente');
      assert.equal(cob.corpo.valor, 25.5);
      assert.match(cob.corpo.copiaCola, /^000201/);
      const minutos = (Date.parse(cob.corpo.expiraEm) - Date.now()) / 60_000;
      assert.ok(minutos > 28 && minutos <= 30.5, `vale 30 minutos (${minutos})`);
      const criado = recebidos.find((r) => r.metodo === 'POST' && r.caminho === '/v1/payments')!;
      assert.equal(criado.chave, cob.corpo.id, 'idempotência = id da cobrança');
      assert.equal(criado.corpo.transaction_amount, 25.5);
      assert.equal(criado.corpo.payment_method_id, 'pix');
      assert.equal(criado.corpo.external_reference, venda);
      assert.deepEqual(criado.corpo.payer, { email: 'caixa@loja.com', identification: { type: 'CPF', number: '52998224725' } });
      assert.match(String(criado.corpo.date_of_expiration), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}-03:00$/);

      // Consulta: pendente → pago (com a data); cancelar depois de pago não cancela
      assert.equal((await chamar('GET', `/pix/cobrancas/${cob.corpo.id}`, tokA)).corpo.situacao, 'pendente');
      const p1 = [...pagamentos.values()].at(-1)!;
      Object.assign(p1, { status: 'approved', status_detail: 'accredited', date_approved: '2026-11-22T15:00:00.000-03:00' });
      const paga = await chamar('GET', `/pix/cobrancas/${cob.corpo.id}`, tokA);
      assert.equal(paga.corpo.situacao, 'pago');
      assert.equal(paga.corpo.pagoEm, '2026-11-22T18:00:00.000Z');
      assert.equal((await chamar('POST', `/pix/cobrancas/${cob.corpo.id}/cancelar`, tokA)).corpo.situacao, 'pago', 'paga não cancela');

      // Cancelar uma pendente; vencida no Mercado Pago fica expirada
      const outra = await chamar('POST', '/pix/cobrancas', tokA, { valor: 7 });
      assert.equal((await chamar('POST', `/pix/cobrancas/${outra.corpo.id}/cancelar`, tokA)).corpo.situacao, 'cancelado');
      assert.ok(recebidos.some((r) => r.metodo === 'PUT' && r.corpo.status === 'cancelled'), 'cancelou no Mercado Pago');
      const terceira = await chamar('POST', '/pix/cobrancas', tokA, { valor: 3 });
      Object.assign([...pagamentos.values()].at(-1)!, { status: 'cancelled', status_detail: 'expired' });
      assert.equal((await chamar('GET', `/pix/cobrancas/${terceira.corpo.id}`, tokA)).corpo.situacao, 'expirado');

      // Outra empresa não vê; desligada, não gera
      assert.equal((await chamar('GET', `/pix/cobrancas/${cob.corpo.id}`, tokB)).status, 404);
      assert.equal((await chamar('PUT', '/integracoes/mercadopago', tokA, { ...base, ativo: false })).status, 200);
      assert.equal((await chamar('POST', '/pix/cobrancas', tokA, { valor: 5 })).status, 409, 'desligada');
      assert.equal((await chamar('DELETE', '/integracoes/mercadopago', tokA)).status, 204);
    } finally {
      mp.close();
      env.MERCADOPAGO_URL = urlOriginal;
    }
  });

  await passo('ERP: NFS-e (configuração, rascunho, emissão na Sefin simulada, rejeição, falha de comunicação, numeração repetida, cancelamento, homologação)', async () => {
    const http = await import('node:http');
    const zlib = await import('node:zlib');
    const crypto = await import('node:crypto');
    const fs = await import('node:fs');
    const { comPlataforma } = await import('../db/contexto.js');
    const forge = (await import('node-forge')).default;
    const pastaXml = process.env.TESTE_NFSE_XML_DIR;
    const guardar = (nome: string, xml: string) => pastaXml && fs.writeFileSync(`${pastaXml}/${nome}.xml`, xml);
    const guardarArquivo = (nome: string, conteudo: Buffer) => pastaXml && fs.writeFileSync(`${pastaXml}/${nome}`, conteudo);

    // Sefin Nacional + ADN simulados: conferem gzip/base64 e a assinatura e devolvem a NFS-e (com a DPS dentro)
    const dps = new Map<string, { chave: string; xml: string }>();
    const recebidas: string[] = [];
    const eventos: string[] = [];
    let falharProxima = false;
    let nNfse = 0;
    const tag = (xml: string, t: string) => xml.match(new RegExp(`<${t}>([^<]*)</${t}>`))?.[1] ?? '';
    const conferirAssinatura = (xml: string, elemento: string) => {
      const id = xml.match(new RegExp(`<${elemento} Id="([^"]+)"`))![1];
      const canonico = xml
        .match(new RegExp(`<${elemento} Id="[^"]+">[\\s\\S]*</${elemento}>`))![0]
        .replace(`<${elemento} `, `<${elemento} xmlns="http://www.sped.fazenda.gov.br/nfse" `);
      assert.equal(tag(xml, 'DigestValue'), crypto.createHash('sha1').update(canonico, 'utf8').digest('base64'), 'digest do elemento assinado');
      assert.ok(xml.includes(`URI="#${id}"`));
      const signedInfo = xml.match(/<SignedInfo[\s\S]*<\/SignedInfo>/)![0];
      const certPem = `-----BEGIN CERTIFICATE-----\n${tag(xml, 'X509Certificate')}\n-----END CERTIFICATE-----`;
      assert.ok(crypto.verify('RSA-SHA1', Buffer.from(signedInfo), certPem, Buffer.from(tag(xml, 'SignatureValue'), 'base64')), 'assinatura RSA confere');
      return id;
    };
    const nfseDe = (idDps: string, xmlDps: string) => {
      nNfse++;
      const chave = `${idDps.slice(3, 10)}2${idDps.slice(11, 25)}${String(nNfse).padStart(13, '0')}2611${String(nNfse).padStart(9, '0')}0`.slice(0, 50).padEnd(50, '0');
      const corpoDps = xmlDps.replace(/^<\?xml[^>]*\?>/, '');
      const xml = `<?xml version="1.0" encoding="UTF-8"?><NFSe xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01"><infNFSe Id="NFS${chave}"><nNFSe>${nNfse}</nNFSe><dhProc>2026-11-26T10:00:00-03:00</dhProc>${corpoDps}</infNFSe></NFSe>`;
      return { chave, xml };
    };
    const responder = (res: import('node:http').ServerResponse, status: number, corpo: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(corpo));
    };
    const gz = (x: string) => zlib.gzipSync(Buffer.from(x)).toString('base64');
    const sefin = http
      .createServer((req, res) => {
        let corpo = '';
        req.on('data', (p) => (corpo += p));
        req.on('end', () => {
          const url = req.url ?? '';
          if (req.method === 'POST' && url === '/SefinNacional/nfse') {
            const xml = zlib.gunzipSync(Buffer.from(JSON.parse(corpo).dpsXmlGZipB64, 'base64')).toString('utf8');
            recebidas.push(xml);
            const id = conferirAssinatura(xml, 'infDPS');
            if (xml.includes('REJEITAR'))
              return responder(res, 400, { tipoAmbiente: 2, idDPS: id, erros: [{ Codigo: 'E0310', Descricao: 'Código de tributação nacional inexistente', Complemento: 'cTribNac' }] });
            if (dps.has(id)) return responder(res, 400, { erros: [{ codigo: 'E0008', descricao: 'DPS já foi processada e gerou uma NFS-e' }] });
            const n = nfseDe(id, xml);
            dps.set(id, n);
            if (falharProxima) {
              falharProxima = false;
              return req.socket.destroy();
            }
            return responder(res, 201, { tipoAmbiente: 2, chaveAcesso: n.chave, nfseXmlGZipB64: gz(n.xml), alertas: [] });
          }
          const mDps = url.match(/^\/SefinNacional\/dps\/(DPS\w+)$/);
          if (req.method === 'GET' && mDps) return dps.has(mDps[1]) ? responder(res, 200, { chaveAcesso: dps.get(mDps[1])!.chave }) : responder(res, 404, { erro: 'não encontrada' });
          const mNfse = url.match(/^\/SefinNacional\/nfse\/(\w{50})$/);
          if (req.method === 'GET' && mNfse) {
            const n = [...dps.values()].find((x) => x.chave === mNfse[1]);
            return n ? responder(res, 200, { nfseXmlGZipB64: gz(n.xml) }) : responder(res, 404, {});
          }
          const mEvt = url.match(/^\/SefinNacional\/nfse\/(\w{50})\/eventos$/);
          if (req.method === 'POST' && mEvt) {
            const xml = zlib.gunzipSync(Buffer.from(JSON.parse(corpo).pedidoRegistroEventoXmlGZipB64, 'base64')).toString('utf8');
            eventos.push(xml);
            conferirAssinatura(xml, 'infPedReg');
            return responder(res, 201, { eventoXmlGZipB64: gz(`<evento>${xml.replace(/^<\?xml[^>]*\?>/, '')}</evento>`) });
          }
          responder(res, 404, { erro: `rota simulada inexistente: ${req.method} ${url}` });
        });
      })
      .listen(0);
    await new Promise((r) => sefin.once('listening', r));
    const porta = (sefin.address() as AddressInfo).port;
    process.env.NFSE_URL_SEFIN_HOMOLOGACAO = `http://127.0.0.1:${porta}/SefinNacional`;
    process.env.NFSE_URL_SEFIN_PRODUCAO = `http://127.0.0.1:${porta}/SefinNacional`;
    try {
      // Empresa A vende serviço (Simples ME/EPP), com um certificado A1 de novo
      assert.equal((await chamar('GET', '/empresa', tokA)).corpo.regime, 'simples');
      await comPlataforma(undefined, (trx) => trx.updateTable('tenants').set({ vendeServico: true }).where('documento', '=', '11222333000181').execute());
      const chaves = forge.pki.rsa.generateKeyPair(1024);
      const cert = forge.pki.createCertificate();
      cert.publicKey = chaves.publicKey;
      cert.serialNumber = '02';
      cert.validity.notBefore = new Date(Date.now() - 86_400_000);
      cert.validity.notAfter = new Date(Date.now() + 86_400_000 * 30);
      cert.setSubject([{ name: 'commonName', value: 'EMPRESA A LTDA:11222333000181' }]);
      cert.setIssuer([{ name: 'commonName', value: 'EMPRESA A LTDA:11222333000181' }]);
      cert.sign(chaves.privateKey);
      const pfx = Buffer.from(forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(chaves.privateKey, [cert], 'nfse123', { algorithm: '3des' })).getBytes(), 'binary').toString('base64');
      const certOk = await chamar('PUT', '/certificado', tokA, { nome: 'a.pfx', arquivo: pfx, senha: 'nfse123' });
      assert.equal(certOk.status, 200, JSON.stringify(certOk.corpo));

      // Sem configuração: rascunho pode, emitir não
      assert.equal((await chamar('GET', '/configuracao-notas', tokA)).corpo.nfse, null);
      const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      const dados = (extra: Record<string, unknown> = {}) => ({ cTribNac: '140101', cNBS: '101011100', descricao: 'Revisão do veículo', valor: 150, aliquotaIss: null, ...extra });
      const r1 = await chamar('POST', '/nfse', tokA, { dataCompetencia: hoje, dados: dados() });
      assert.equal(r1.status, 200, JSON.stringify(r1.corpo));
      assert.equal(r1.corpo.situacao, 'rascunho');
      assert.equal(r1.corpo.ambiente, 'homologacao');
      const semConfig = await chamar('POST', `/nfse/${r1.corpo.id}/emitir`, tokA);
      assert.equal(semConfig.status, 400);
      assert.match(semConfig.corpo.erro, /Configure a emissão de NFS-e/);

      // Configuração (o último número de homologação não vem do painel)
      const cfg = {
        ambiente: 'homologacao', serie: '1', ultimoNumeroProducao: '41', ultimoNumeroHomologacao: '999', inscricaoMunicipal: '12.345-6',
        regApTribSN: '1', regEspTrib: '0', cTribNac: '140101', cTribMun: '', cNBS: '', aliquotaIss: 2, tributosSimples: 6,
      };
      assert.equal((await chamar('PUT', '/configuracao-notas/nfse', tokA, { ...cfg, serie: '90000' })).status, 400, 'série acima de 89999');
      const salva = await chamar('PUT', '/configuracao-notas/nfse', tokA, cfg);
      assert.equal(salva.status, 200, JSON.stringify(salva.corpo));
      assert.equal(salva.corpo.nfse.ultimoNumeroHomologacao, '0', 'o painel não muda a numeração de homologação');
      assert.equal(salva.corpo.nfse.aliquotaIss, 2);

      // Validações antes de enviar
      const zerada = await chamar('POST', '/nfse', tokA, { dataCompetencia: hoje, dados: dados({ valor: 0, cNBS: '' }) });
      const zr = await chamar('POST', `/nfse/${zerada.corpo.id}/emitir`, tokA);
      assert.equal(zr.status, 400);
      assert.ok(zr.corpo.campos['dados.valor'], JSON.stringify(zr.corpo));
      assert.ok(zr.corpo.campos['dados.cNBS'], 'sem NBS na nota nem na configuração: obrigatório');
      const futura = await chamar('POST', '/nfse', tokA, { dataCompetencia: '2099-01-01', dados: dados() });
      assert.ok((await chamar('POST', `/nfse/${futura.corpo.id}/emitir`, tokA)).corpo.campos.dataCompetencia);
      assert.equal((await chamar('DELETE', `/nfse/${zerada.corpo.id}`, tokA)).status, 204);
      assert.equal((await chamar('DELETE', `/nfse/${futura.corpo.id}`, tokA)).status, 204);

      // 1) Emissão sem tomador: DPS 1, leiaute da produção restrita, assinada
      const e1 = await chamar('POST', `/nfse/${r1.corpo.id}/emitir`, tokA);
      assert.equal(e1.status, 200, JSON.stringify(e1.corpo));
      assert.equal(e1.corpo.situacao, 'autorizada', JSON.stringify(e1.corpo.mensagens));
      assert.equal(e1.corpo.numeroDps, 1);
      assert.equal(e1.corpo.serie, '1');
      assert.equal(e1.corpo.numeroNfse, String(nNfse));
      assert.match(e1.corpo.chaveAcesso, /^\d{50}$/);
      const x1 = recebidas.at(-1)!;
      guardar('pr-sem-tomador', x1);
      assert.ok(x1.startsWith('<?xml version="1.0" encoding="UTF-8"?><DPS xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01"><infDPS Id="DPS2931350211222333000181000010000000000000'), x1.slice(0, 200));
      assert.equal(tag(x1, 'tpAmb'), '2');
      assert.equal(tag(x1, 'finNFSe'), '0', 'leiaute da produção restrita');
      assert.equal(tag(x1, 'indDest'), '0');
      assert.equal(tag(x1, 'cLocEmi'), '2931350');
      assert.equal(tag(x1, 'IM'), '123456');
      assert.ok(!/<prest>[\s\S]*<xNome>[\s\S]*<\/prest>/.test(x1), 'prestador emitente: sem nome');
      assert.ok(!x1.includes('<toma>'), 'tomador não identificado');
      assert.equal(tag(x1, 'opSimpNac'), '3');
      assert.equal(tag(x1, 'regApTribSN'), '1');
      assert.equal(tag(x1, 'cTribNac'), '140101');
      assert.equal(tag(x1, 'cNBS'), '101011100');
      assert.equal(tag(x1, 'vServ'), '150.00');
      assert.equal(tag(x1, 'pAliq'), '2.00', 'alíquota da configuração');
      assert.equal(tag(x1, 'tpRetISSQN'), '1');
      assert.equal(tag(x1, 'pTotTribSN'), '6.00', 'ME/EPP: tributos aproximados do Simples');
      assert.equal(tag(x1, 'dCompet'), hoje);
      assert.equal((await chamar('POST', `/nfse/${r1.corpo.id}/emitir`, tokA)).status, 409, 'já emitida');
      assert.equal((await chamar('DELETE', `/nfse/${r1.corpo.id}`, tokA)).status, 409, 'autorizada não se exclui');
      assert.equal((await chamar('POST', '/nfse', tokA, { id: r1.corpo.id, dataCompetencia: hoje, dados: dados() })).status, 409, 'autorizada não se altera');
      const xml = await fetch(`${base}/nfse/${r1.corpo.id}/xml`, { headers: { authorization: `Bearer ${tokA}` } });
      assert.equal(xml.status, 200);
      assert.match(await xml.text(), /<NFSe xmlns=/);
      const pdf = await fetch(`${base}/nfse/${r1.corpo.id}/danfse`, { headers: { authorization: `Bearer ${tokA}` } });
      assert.equal(pdf.status, 200);
      assert.equal(pdf.headers.get('content-type'), 'application/pdf');
      const pdfBytes = Buffer.from(await pdf.arrayBuffer());
      assert.equal(pdfBytes.subarray(0, 5).toString(), '%PDF-', 'DANFSe gerado aqui (NT 008/2026), sem o ADN');
      guardarArquivo('danfse-sem-tomador.pdf', pdfBytes);

      // 2) Tomador com CNPJ e endereço, ISS retido e desconto
      const cli = await chamar('POST', '/pessoas', tokA, {
        tipoPessoa: 'juridica', documento: '31.742.055/0001-09', nome: 'Transportes Silva', razaoSocial: 'Transportes Silva & Filhos Ltda',
        papeis: { cliente: true, fornecedor: false, transportadora: false }, emails: ['financeiro@silva.com'], inscricaoMunicipal: '998877',
        endereco: { cep: '45985580', logradouro: 'Av. Brasil', numero: '', bairro: 'Centro', cidadeIbge: 2931350, estado: 'BA' },
      });
      assert.equal(cli.status, 201, JSON.stringify(cli.corpo));
      const r2 = await chamar('POST', '/nfse', tokA, {
        dataCompetencia: hoje, clienteId: cli.corpo.id,
        dados: dados({ issRetido: true, descontoIncondicionado: 10, aliquotaIss: 3.5, pedido: 'OS 15', infComplementares: 'Garantia de 90 dias <peças>' }),
      });
      assert.equal(r2.corpo.clienteNome, 'Transportes Silva');
      const e2 = await chamar('POST', `/nfse/${r2.corpo.id}/emitir`, tokA);
      assert.equal(e2.corpo.situacao, 'autorizada', JSON.stringify(e2.corpo));
      assert.equal(e2.corpo.numeroDps, 2);
      assert.equal(e2.corpo.clienteNome, 'Transportes Silva & Filhos Ltda', 'razão social do tomador');
      const x2 = recebidas.at(-1)!;
      guardar('pr-com-tomador', x2);
      const toma = x2.match(/<toma>[\s\S]*<\/toma>/)![0];
      assert.equal(tag(toma, 'CNPJ'), '31742055000109');
      assert.equal(tag(toma, 'xNome'), 'Transportes Silva &amp; Filhos Ltda');
      assert.equal(tag(toma, 'cMun'), '2931350');
      assert.equal(tag(toma, 'nro'), 'S/N');
      assert.equal(tag(toma, 'email'), 'financeiro@silva.com');
      assert.equal(tag(x2, 'tpRetISSQN'), '2');
      assert.equal(tag(x2, 'pAliq'), '3.50', 'alíquota da nota');
      assert.equal(tag(x2, 'vDescIncond'), '10.00');
      assert.equal(tag(x2, 'xPed'), 'OS 15');
      assert.equal(tag(x2, 'xInfComp'), 'Garantia de 90 dias &lt;peças&gt;');
      // ISS retido sem endereço do tomador: recusado antes de enviar (não gasta número)
      const cliSemEnd = await chamar('POST', '/pessoas', tokA, { tipoPessoa: 'fisica', documento: '283.917.460-03', nome: 'Ana', papeis: { cliente: true, fornecedor: false, transportadora: false } });
      assert.equal(cliSemEnd.status, 201, JSON.stringify(cliSemEnd.corpo));
      const r2b = await chamar('POST', '/nfse', tokA, { dataCompetencia: hoje, clienteId: cliSemEnd.corpo.id, dados: dados({ issRetido: true }) });
      const e2b = await chamar('POST', `/nfse/${r2b.corpo.id}/emitir`, tokA);
      assert.equal(e2b.status, 400);
      assert.ok(e2b.corpo.campos['dados.issRetido']);
      assert.equal((await chamar('GET', `/nfse/${r2b.corpo.id}`, tokA)).corpo.numeroDps, null);

      // 3) Rejeição: fica com o número; corrigida, sai com o mesmo
      const r3 = await chamar('POST', '/nfse', tokA, { dataCompetencia: hoje, dados: dados({ descricao: 'REJEITAR' }) });
      const e3 = await chamar('POST', `/nfse/${r3.corpo.id}/emitir`, tokA);
      assert.equal(e3.corpo.situacao, 'rejeitada');
      assert.equal(e3.corpo.numeroDps, 3);
      assert.deepEqual(e3.corpo.mensagens, [{ codigo: 'E0310', descricao: 'Código de tributação nacional inexistente', complemento: 'cTribNac', tipo: 'erro' }]);
      assert.equal((await chamar('POST', '/nfse', tokA, { id: r3.corpo.id, dataCompetencia: hoje, dados: dados({ descricao: 'Serviço corrigido' }) })).status, 200, 'rejeitada pode ser corrigida');
      const e3b = await chamar('POST', `/nfse/${r3.corpo.id}/emitir`, tokA);
      assert.equal(e3b.corpo.situacao, 'autorizada');
      assert.equal(e3b.corpo.numeroDps, 3, 'mesmo número');
      assert.deepEqual(e3b.corpo.mensagens, []);

      // 4) Resposta perdida: volta a rascunho; a próxima emissão acha a NFS-e pela DPS (sem reenviar)
      const r4 = await chamar('POST', '/nfse', tokA, { dataCompetencia: hoje, dados: dados({ descricao: 'Serviço com queda' }) });
      falharProxima = true;
      const e4 = await chamar('POST', `/nfse/${r4.corpo.id}/emitir`, tokA);
      assert.equal(e4.status, 502, JSON.stringify(e4.corpo));
      const depois = (await chamar('GET', `/nfse/${r4.corpo.id}`, tokA)).corpo;
      assert.equal(depois.situacao, 'rascunho');
      assert.equal(depois.mensagens[0].codigo, 'COMUNICACAO');
      const envios = recebidas.length;
      const e4b = await chamar('POST', `/nfse/${r4.corpo.id}/emitir`, tokA);
      assert.equal(e4b.corpo.situacao, 'autorizada', JSON.stringify(e4b.corpo));
      assert.equal(e4b.corpo.numeroDps, 4);
      assert.equal(recebidas.length, envios, 'não reenviou a DPS');

      // 5) Número já usado por outro sistema: rejeitada sem número; emitida de novo, ganha o próximo
      const idOutro = `DPS29313502112223330001810000100000000000000${'5'}`;
      assert.equal(idOutro.length, 45);
      dps.set(idOutro, nfseDe(idOutro, '<DPS><infDPS><dhEmi>2026-01-01T00:00:00-03:00</dhEmi></infDPS></DPS>'));
      const r5 = await chamar('POST', '/nfse', tokA, { dataCompetencia: hoje, dados: dados({ descricao: 'Número repetido' }) });
      const e5 = await chamar('POST', `/nfse/${r5.corpo.id}/emitir`, tokA);
      assert.equal(e5.corpo.situacao, 'rejeitada', JSON.stringify(e5.corpo));
      assert.equal(e5.corpo.numeroDps, null);
      assert.ok(e5.corpo.mensagens.some((m: { codigo: string }) => m.codigo === 'NUMERACAO'));
      const e5b = await chamar('POST', `/nfse/${r5.corpo.id}/emitir`, tokA);
      assert.equal(e5b.corpo.situacao, 'autorizada', JSON.stringify(e5b.corpo));
      assert.equal(e5b.corpo.numeroDps, 6);

      // 6) Cancelamento (evento e101101 assinado)
      assert.equal((await chamar('POST', `/nfse/${r2.corpo.id}/cancelar`, tokA, { motivo: '1', justificativa: 'curta' })).status, 400);
      const c = await chamar('POST', `/nfse/${r2.corpo.id}/cancelar`, tokA, { motivo: '2', justificativa: 'Serviço não foi prestado ao cliente' });
      assert.equal(c.status, 200, JSON.stringify(c.corpo));
      assert.equal(c.corpo.situacao, 'cancelada');
      const ev = eventos.at(-1)!;
      guardar('pr-cancelamento', ev);
      assert.ok(ev.includes(`<infPedReg Id="PRE${e2.corpo.chaveAcesso}101101">`));
      assert.equal(tag(ev, 'CNPJAutor'), '11222333000181');
      assert.equal(tag(ev, 'cMotivo'), '2');
      assert.equal((await chamar('POST', `/nfse/${r2.corpo.id}/cancelar`, tokA, { motivo: '2', justificativa: 'Serviço não foi prestado ao cliente' })).status, 409, 'já cancelada');
      const pdfCanc = await fetch(`${base}/nfse/${r2.corpo.id}/danfse`, { headers: { authorization: `Bearer ${tokA}` } });
      assert.equal(pdfCanc.status, 200, 'cancelada também tem DANFSe com a marca d’água');
      guardarArquivo('danfse-cancelada.pdf', Buffer.from(await pdfCanc.arrayBuffer()));

      // Lista: abas, busca, totais; outra empresa não vê
      const lista = (await chamar('GET', `/nfse?de=${hoje}&ate=${hoje}`, tokA)).corpo;
      assert.equal(lista.ambiente, 'homologacao');
      assert.deepEqual(lista.contagens, { todos: 6, rascunho: 1, autorizada: 4, rejeitada: 0, cancelada: 1 });
      assert.equal(lista.valorAutorizado, 600);
      assert.equal((await chamar('GET', '/nfse?aba=cancelada', tokA)).corpo.itens[0].id, r2.corpo.id);
      assert.equal((await chamar('GET', '/nfse?busca=queda', tokA)).corpo.itens.length, 1);
      assert.equal((await chamar('GET', `/nfse/${r1.corpo.id}`, tokB)).status, 404, 'isolamento');
      assert.equal((await chamar('GET', '/nfse', tokB)).corpo.total, 0);

      // Produção: outro leiaute (sem finNFSe/indDest; xDescServ antes do cNBS), numeração da configuração (41 → 42)
      assert.equal((await chamar('PUT', '/configuracao-notas/nfse', tokA, { ...cfg, ambiente: 'producao', cNBS: '101011100' })).status, 200);
      assert.equal((await chamar('GET', '/nfse', tokA)).corpo.total, 0, 'a lista mostra o ambiente configurado');
      const rp = await chamar('POST', '/nfse', tokA, { dataCompetencia: hoje, dados: dados() });
      assert.equal(rp.corpo.ambiente, 'producao');
      const ep = await chamar('POST', `/nfse/${rp.corpo.id}/emitir`, tokA);
      assert.equal(ep.corpo.situacao, 'autorizada', JSON.stringify(ep.corpo));
      assert.equal(ep.corpo.numeroDps, 42);
      const xp = recebidas.at(-1)!;
      guardar('prod', xp);
      assert.equal(tag(xp, 'tpAmb'), '1');
      assert.ok(!xp.includes('<finNFSe>') && !xp.includes('<indDest>'), 'leiaute de produção');
      assert.ok(xp.indexOf('<xDescServ>') < xp.indexOf('<cNBS>'), 'produção: xDescServ antes do cNBS');
      assert.equal((await chamar('GET', '/configuracao-notas', tokA)).corpo.nfse.ultimoNumeroProducao, '42');

      // Apagar NFS-e de homologação: só elas (a de produção fica) e a numeração de homologação recomeça
      const apagou = await chamar('DELETE', '/nfse/homologacao', tokA);
      assert.equal(apagou.status, 200, JSON.stringify(apagou.corpo));
      assert.equal(apagou.corpo.excluidas, 6);
      assert.equal((await chamar('GET', '/nfse?ambiente=homologacao', tokA)).corpo.total, 0);
      assert.equal((await chamar('GET', '/nfse?ambiente=producao', tokA)).corpo.total, 1);
      assert.equal((await chamar('GET', '/configuracao-notas', tokA)).corpo.nfse.ultimoNumeroHomologacao, '0');

      // Empresa que não vende serviço não emite
      await comPlataforma(undefined, (trx) => trx.updateTable('tenants').set({ vendeServico: false }).where('documento', '=', '11222333000181').execute());
      const rs = await chamar('POST', '/nfse', tokA, { dataCompetencia: hoje, dados: dados() });
      const es = await chamar('POST', `/nfse/${rs.corpo.id}/emitir`, tokA);
      assert.equal(es.status, 400);
      assert.match(es.corpo.erro, /Serviço/);
      assert.equal((await chamar('DELETE', `/nfse/${rs.corpo.id}`, tokA)).status, 204);
    } finally {
      sefin.close();
      delete process.env.NFSE_URL_SEFIN_HOMOLOGACAO;
      delete process.env.NFSE_URL_SEFIN_PRODUCAO;
    }
  });

  await passo('ERP: NFC-e (documento próprio da venda sem mexer no estoque/financeiro, emissão na SEFAZ simulada, rejeição, contingência e transmissão, duplicidade, QR Code 2, cancelamento, inutilização)', async () => {
    const http = await import('node:http');
    const crypto = await import('node:crypto');
    const { comPlataforma } = await import('../db/contexto.js');
    const { religarDisjuntores } = await import('../modulos/erp/nfce/sefaz.js');
    const NS = 'http://www.portalfiscal.inf.br/nfe';
    const tag = (xml: string, t: string) => xml.match(new RegExp(`<${t}>([^<]*)</${t}>`))?.[1] ?? '';
    type Nfce = { id: string; situacao: string; serie: number | null; numero: number | null; chaveAcesso: string | null; contingencia: boolean; qrCode: string | null; protocolo: string | null; total: number; mensagens: { codigo: string; descricao: string }[]; vendaId: string | null; dados: { itens: unknown[] } };

    // SEFAZ simulada: confere a assinatura, guarda as autorizadas por série/número e responde conforme o modo
    let modo: 'ok' | 'rejeitar' | 'cair' | 'autorizar-e-cair' | '407' | 'paralisada' = 'ok';
    const autorizadas = new Map<string, { chave: string; nProt: string }>();
    const recebidas: string[] = [];
    let nProt = 0;
    const conferirAssinatura = (xml: string, elemento: string) => {
      const el = xml.match(new RegExp(`<${elemento} Id="[^"]+"[^>]*>[\\s\\S]*?</${elemento}>`))![0];
      const canonico = el.replace(`<${elemento} `, `<${elemento} xmlns="${NS}" `);
      assert.equal(tag(xml, 'DigestValue'), crypto.createHash('sha1').update(canonico, 'utf8').digest('base64'), `digest do ${elemento}`);
      const signedInfo = xml.match(/<SignedInfo[\s\S]*?<\/SignedInfo>/)![0];
      const certPem = `-----BEGIN CERTIFICATE-----\n${tag(xml, 'X509Certificate')}\n-----END CERTIFICATE-----`;
      assert.ok(crypto.verify('RSA-SHA1', Buffer.from(signedInfo), certPem, Buffer.from(tag(xml, 'SignatureValue'), 'base64')), `assinatura do ${elemento}`);
      return certPem;
    };
    const prot = (chave: string, cStat: string, xMotivo: string, n = '') =>
      `<protNFe versao="4.00"><infProt><tpAmb>2</tpAmb><verAplic>SIM</verAplic><chNFe>${chave}</chNFe><dhRecbto>2026-11-27T10:00:00-03:00</dhRecbto>${n ? `<nProt>${n}</nProt>` : ''}<cStat>${cStat}</cStat><xMotivo>${xMotivo}</xMotivo></infProt></protNFe>`;
    const sefaz = http
      .createServer((req, res) => {
        let corpo = '';
        req.on('data', (p) => (corpo += p));
        req.on('end', () => {
          const dados = corpo.match(/<nfeDadosMsg[^>]*>([\s\S]*)<\/nfeDadosMsg>/)?.[1] ?? '';
          const responder = (xml: string) => {
            res.writeHead(200, { 'content-type': 'application/soap+xml; charset=utf-8' });
            res.end(`<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body><nfeResultMsg>${xml}</nfeResultMsg></soap:Body></soap:Envelope>`);
          };
          const url = req.url ?? '';
          if (url === '/autorizacao') {
            recebidas.push(dados);
            if (modo === 'cair') return req.socket.destroy();
            if (modo === 'paralisada') return responder(`<retEnviNFe xmlns="${NS}" versao="4.00"><cStat>108</cStat><xMotivo>Servico Paralisado Momentaneamente</xMotivo></retEnviNFe>`);
            const cert = conferirAssinatura(dados, 'infNFe');
            const chave = dados.match(/Id="NFe(\d{44})"/)![1];
            const qr = tag(dados, 'qrCode');
            const lote = (p: string) => responder(`<retEnviNFe xmlns="${NS}" versao="4.00"><cStat>104</cStat><xMotivo>Lote processado</xMotivo>${p}</retEnviNFe>`);
            // Contingência: confere a assinatura do QR Code 3 (os 7 primeiros parâmetros)
            if (tag(dados, 'tpEmis') === '9' && qr.includes('|3|')) {
              const p = qr.split('?p=')[1].split('|');
              assert.ok(crypto.verify('RSA-SHA1', Buffer.from(p.slice(0, 7).join('|')), cert, Buffer.from(p[7], 'base64')), 'assinatura do QR Code 3');
            }
            if (modo === '407' && qr.includes('|3|')) return lote(prot(chave, '407', 'Rejeicao: NFC-e com qrCode na versao 3'));
            if (modo === 'rejeitar') return lote(prot(chave, '778', 'Rejeicao: Informado NCM inexistente [nItem:1]'));
            const numero = `${tag(dados, 'serie')}-${tag(dados, 'nNF')}`;
            const ja = autorizadas.get(numero);
            if (ja) return lote(prot(chave, ja.chave === chave ? '204' : '539', `Rejeicao: Duplicidade de NF-e${ja.chave === chave ? '' : ' com diferenca na Chave de Acesso'} [chNFe:${ja.chave}][nProt:${ja.nProt}]`));
            const n = String(329260000000000 + ++nProt);
            autorizadas.set(numero, { chave, nProt: n });
            if (modo === 'autorizar-e-cair') return req.socket.destroy();
            return lote(prot(chave, '100', 'Autorizado o uso da NF-e', n));
          }
          if (url === '/consultaProtocolo') {
            const chave = tag(dados, 'chNFe');
            const a = [...autorizadas.values()].find((x) => x.chave === chave);
            return responder(
              `<retConsSitNFe xmlns="${NS}" versao="4.00">${a ? `<cStat>100</cStat><xMotivo>Autorizado o uso da NF-e</xMotivo>${prot(chave, '100', 'Autorizado o uso da NF-e', a.nProt)}` : '<cStat>217</cStat><xMotivo>Rejeicao: NF-e nao consta na base de dados da SEFAZ</xMotivo>'}</retConsSitNFe>`,
            );
          }
          if (url === '/recepcaoEvento') {
            conferirAssinatura(dados, 'infEvento');
            return responder(
              `<retEnvEvento xmlns="${NS}" versao="1.00"><cStat>128</cStat><xMotivo>Lote de Evento Processado</xMotivo><retEvento versao="1.00"><infEvento><cStat>135</cStat><xMotivo>Evento registrado e vinculado a NF-e</xMotivo><chNFe>${tag(dados, 'chNFe')}</chNFe><nProt>329260000099999</nProt></infEvento></retEvento></retEnvEvento>`,
            );
          }
          if (url === '/inutilizacao') {
            conferirAssinatura(dados, 'infInut');
            return responder(`<retInutNFe xmlns="${NS}" versao="4.00"><infInut><cStat>102</cStat><xMotivo>Inutilizacao de numero homologado</xMotivo><nProt>329260000088888</nProt></infInut></retInutNFe>`);
          }
          res.writeHead(404).end();
        });
      })
      .listen(0);
    await new Promise((r) => sefaz.once('listening', r));
    process.env.NFCE_URL_SIMULADA = `http://127.0.0.1:${(sefaz.address() as AddressInfo).port}`;
    religarDisjuntores();
    try {
      // Empresa A (o certificado A1 é o do passo da NFS-e); sem IE a NFC-e não sai
      const empresaA = { inscricaoEstadual: 'ISENTO', uf: 'BA', cidadeIbge: 2931350, cidade: 'TEIXEIRA DE FREITAS', logradouro: 'Rua 5', numero: '1', bairro: 'Centro', cep: '45991020', regime: 'simples' as const, optanteMei: false };
      await comPlataforma(undefined, (trx) => trx.updateTable('tenants').set(empresaA).where('documento', '=', '11222333000181').execute());
      const formas = (await chamar('GET', '/formas-pagamento', tokA)).corpo as { id: string; nome: string; meioNfe: string }[];
      const dinheiro = formas.find((f) => f.meioNfe === '01')!;
      const credito = formas.find((f) => f.meioNfe === '03')!;
      const prod = await chamar('POST', '/produtos', tokA, { nome: 'AGUA MINERAL 500ML', valor: 3.5, unidade: 'Unidade (UN)', ncm: '22011000', ean: '7896000000019' });
      assert.equal(prod.status, 201, JSON.stringify(prod.corpo));
      const semNcm = await chamar('POST', '/produtos', tokA, { nome: 'PRODUTO SEM NCM', valor: 10, unidade: 'Unidade (UN)' });
      const estoque = async (id: string) => Number((await chamar('GET', `/produtos/${id}`, tokA)).corpo.estoque);
      const lancamentosA = () =>
        comPlataforma(undefined, async (trx) =>
          Number((await trx.selectFrom('lancamentos').innerJoin('tenants', 'tenants.id', 'lancamentos.tenantId').select((eb) => eb.fn.countAll<string>().as('n')).where('tenants.documento', '=', '11222333000181').executeTakeFirstOrThrow()).n),
        );
      const estoqueAntes = await estoque(prod.corpo.id);
      const lancAntes = await lancamentosA();
      const item = (q = 2) => ({ produtoId: prod.corpo.id, nome: 'AGUA MINERAL 500ML', quantidade: q, valor: 3.5 });
      const emitir = async (id: string) => (await chamar('POST', `/nfce/${id}/emitir`, tokA)) as { status: number; corpo: Nfce & { erro?: string } };

      // NFC-e da venda: cópia dos itens e pagamentos; editar a nota não muda a venda, o estoque nem o financeiro
      const venda = ((await chamar('GET', '/caixa/vendas-pdv?limite=1', tokA)).corpo.itens as { id: string; itens: unknown[]; total: number; nfce: string }[])[0];
      const daVenda = await chamar('POST', `/nfce/da-venda/${venda.id}`, tokA);
      assert.equal(daVenda.status, 200, JSON.stringify(daVenda.corpo));
      assert.deepEqual([daVenda.corpo.situacao, daVenda.corpo.vendaId, daVenda.corpo.dados.itens.length, daVenda.corpo.total], ['rascunho', venda.id, venda.itens.length, venda.total]);
      assert.equal((await chamar('POST', `/nfce/da-venda/${venda.id}`, tokA)).corpo.id, daVenda.corpo.id, 'a venda tem uma NFC-e só');
      const editada = await chamar('POST', '/nfce', tokA, { id: daVenda.corpo.id, documentoConsumidor: '123.456.789-09', clienteNome: 'Fulano', dados: { itens: [item(3)], pagamentos: [{ formaPagamentoId: dinheiro.id, nome: 'Dinheiro', valor: 20 }] } });
      assert.deepEqual([editada.status, editada.corpo.total, editada.corpo.documentoConsumidor], [200, 10.5, '12345678909']);
      assert.equal((await chamar('POST', '/nfce', tokA, { documentoConsumidor: '111.111.111-11', dados: {} })).status, 400, 'CPF inválido');

      // Validações: sem IE e com produto sem NCM, numa mensagem só
      const ruim = await chamar('POST', '/nfce', tokA, { dados: { itens: [item(), { produtoId: semNcm.corpo.id, nome: 'PRODUTO SEM NCM', quantidade: 1, valor: 10 }], pagamentos: [{ formaPagamentoId: dinheiro.id, nome: 'Dinheiro', valor: 5 }] } });
      const semIe = await emitir(ruim.corpo.id);
      assert.deepEqual([semIe.status, /inscrição estadual/.test(semIe.corpo.erro ?? '')], [400, true], String(semIe.corpo.erro));
      await comPlataforma(undefined, (trx) => trx.updateTable('tenants').set({ inscricaoEstadual: '123456789' }).where('documento', '=', '11222333000181').execute());
      const faltas = await emitir(ruim.corpo.id);
      assert.equal(faltas.status, 400);
      assert.match(faltas.corpo.erro!, /PRODUTO SEM NCM" está sem NCM.*não cobrem o total/);
      assert.equal((await chamar('DELETE', `/nfce/${ruim.corpo.id}`, tokA)).status, 204, 'sem número: exclui');

      // Autorizada (QR Code 3, série online 2 da configuração, homologação começa no 1); a venda fica "emitida"
      const ok = await emitir(daVenda.corpo.id);
      assert.equal(ok.status, 200, JSON.stringify(ok.corpo));
      assert.deepEqual([ok.corpo.situacao, ok.corpo.serie, ok.corpo.numero, ok.corpo.contingencia], ['autorizada', 2, 1, false]);
      assert.ok(ok.corpo.qrCode?.endsWith(`?p=${ok.corpo.chaveAcesso}|3|2`), ok.corpo.qrCode ?? '');
      assert.ok(recebidas.at(-1)!.includes('<dest><CPF>12345678909</CPF><xNome>Fulano</xNome>'), 'CPF na nota');
      assert.ok(recebidas.at(-1)!.includes('<tPag>01</tPag><vPag>20.00</vPag></detPag><vTroco>9.50</vTroco>'), 'troco');
      assert.equal((await chamar('GET', `/caixa/vendas-pdv/${venda.id}`, tokA)).corpo.nfce, 'emitida');
      assert.equal((await chamar('GET', `/caixa/vendas-pdv/${venda.id}`, tokA)).corpo.itens.length, venda.itens.length, 'a venda continua com os itens dela');
      assert.equal((await emitir(daVenda.corpo.id)).status, 409, 'já emitida');
      assert.equal((await chamar('POST', '/nfce', tokA, { id: daVenda.corpo.id, dados: { itens: [] } })).status, 409, 'emitida não muda');
      const pdf = await fetch(`${base}/nfce/${daVenda.corpo.id}/danfe`, { headers: { authorization: `Bearer ${tokA}` } });
      assert.deepEqual([pdf.status, (await pdf.text()).startsWith('%PDF')], [200, true], 'DANFE NFC-e');
      const xml = await fetch(`${base}/nfce/${daVenda.corpo.id}/xml`, { headers: { authorization: `Bearer ${tokA}` } });
      assert.ok((await xml.text()).startsWith(`<?xml version="1.0" encoding="UTF-8"?><nfeProc xmlns="${NS}" versao="4.00"><NFe`));

      // Rejeitada: corrige e emite de novo com o mesmo número; sem corrigir, inutiliza
      const nova = async (q = 1) => (await chamar('POST', '/nfce', tokA, { dados: { itens: [item(q)], pagamentos: [{ formaPagamentoId: credito.id, nome: 'Crédito', valor: 3.5 * q }] } })).corpo as Nfce;
      modo = 'rejeitar';
      const rej = await emitir((await nova()).id);
      assert.deepEqual([rej.corpo.situacao, rej.corpo.numero, rej.corpo.mensagens[0].codigo], ['rejeitada', 2, '778']);
      assert.ok(recebidas.at(-1)!.includes('<tPag>03</tPag><vPag>3.50</vPag><card><tpIntegra>2</tpIntegra></card>'), 'cartão com o grupo card');
      assert.equal((await chamar('DELETE', `/nfce/${rej.corpo.id}`, tokA)).status, 409, 'numerada não exclui');
      modo = 'ok';
      const corrigida = await emitir(rej.corpo.id);
      assert.deepEqual([corrigida.corpo.situacao, corrigida.corpo.numero, corrigida.corpo.chaveAcesso], ['autorizada', 2, rej.corpo.chaveAcesso], 'mesmo número e mesma chave');
      modo = 'rejeitar';
      const inut = await emitir((await nova()).id);
      assert.equal(inut.corpo.numero, 3);
      const inutilizada = await chamar('POST', `/nfce/${inut.corpo.id}/inutilizar`, tokA, { justificativa: 'Venda desistida pelo cliente' });
      assert.equal(inutilizada.corpo.situacao, 'inutilizada', JSON.stringify(inutilizada.corpo));

      // SEFAZ fora: contingência off-line (mesmo número, tpEmis 9, QR Code assinado); a próxima vai direto (disjuntor)
      modo = 'cair';
      const off = await emitir((await nova(2)).id);
      assert.deepEqual([off.status, off.corpo.situacao, off.corpo.numero, off.corpo.contingencia], [200, 'contingencia', 4, true], JSON.stringify(off.corpo));
      assert.equal(off.corpo.chaveAcesso![34], '9');
      assert.match(off.corpo.qrCode!, /\|3\|2\|\d{2}\|7\.00\|\|\|[A-Za-z0-9+/=]+$/);
      const enviadasAntes = recebidas.length;
      const direto = await emitir((await nova()).id);
      assert.deepEqual([direto.corpo.situacao, direto.corpo.numero, recebidas.length], ['contingencia', 5, enviadasAntes], 'disjuntor: nem tentou a SEFAZ');
      assert.equal((await chamar('POST', `/nfce/${off.corpo.id}/cancelar`, tokA, { justificativa: 'Cancelamento antes de transmitir' })).status, 409, 'contingência não cancela antes de autorizar');
      const pdfOff = await fetch(`${base}/nfce/${off.corpo.id}/danfe`, { headers: { authorization: `Bearer ${tokA}` } });
      assert.equal(pdfOff.status, 200, 'DANFE da contingência');
      // A SEFAZ voltou: a transmissão autoriza as duas
      modo = 'ok';
      const tr = await chamar('POST', '/nfce/transmitir-pendentes', tokA);
      assert.equal(tr.corpo.tratadas, 2, JSON.stringify(tr.corpo));
      for (const n of [off, direto]) {
        const a = (await chamar('GET', `/nfce/${n.corpo.id}`, tokA)).corpo as Nfce;
        assert.deepEqual([a.situacao, a.contingencia, a.chaveAcesso], ['autorizada', true, n.corpo.chaveAcesso]);
      }

      // Resposta perdida com a nota autorizada online: a contingência volta 539 e a nota adota a autorização online
      religarDisjuntores();
      modo = 'autorizar-e-cair';
      const perdida = await emitir((await nova()).id);
      assert.equal(perdida.corpo.situacao, 'contingencia');
      const online = [...autorizadas.values()].at(-1)!;
      modo = 'ok';
      await chamar('POST', '/nfce/transmitir-pendentes', tokA);
      const adotada = (await chamar('GET', `/nfce/${perdida.corpo.id}`, tokA)).corpo as Nfce;
      assert.deepEqual([adotada.situacao, adotada.chaveAcesso, adotada.contingencia, adotada.protocolo], ['autorizada', online.chave, false, online.nProt]);

      // UF que recusa o QR Code 3 (407): reenvia com o 2 (CSC da configuração), sem assinar de novo
      religarDisjuntores();
      modo = '407';
      const v2 = await emitir((await nova()).id);
      assert.equal(v2.corpo.situacao, 'autorizada', JSON.stringify(v2.corpo));
      assert.match(v2.corpo.qrCode!, /\|2\|2\|2\|[0-9A-F]{40}$/);
      modo = 'ok';

      // Serviço paralisado (108) também vai para a contingência
      religarDisjuntores();
      modo = 'paralisada';
      assert.equal((await emitir((await nova()).id)).corpo.situacao, 'contingencia');
      modo = 'ok';
      religarDisjuntores();
      await chamar('POST', '/nfce/transmitir-pendentes', tokA);

      // Cancelamento
      const canc = await chamar('POST', `/nfce/${daVenda.corpo.id}/cancelar`, tokA, { justificativa: 'Venda cancelada a pedido do cliente' });
      assert.equal(canc.corpo.situacao, 'cancelada', JSON.stringify(canc.corpo));
      assert.equal((await chamar('GET', `/caixa/vendas-pdv/${venda.id}`, tokA)).corpo.nfce, 'cancelada');
      assert.notEqual((await chamar('POST', `/nfce/da-venda/${venda.id}`, tokA)).corpo.id, daVenda.corpo.id, 'cancelada: a venda pode ter outra');

      // Regime normal: o grupo do produto define o ICMS e a nota leva o IBS/CBS (2026: IBS 0,1% UF, CBS 0,9%)
      await comPlataforma(undefined, (trx) => trx.updateTable('tenants').set({ regime: 'normal' }).where('documento', '=', '11222333000181').execute());
      const grupo = await chamar('POST', '/grupos-tributarios', tokA, { nome: 'Revenda tributada NFC-e', cfopInterno: '5102', cfopExterno: '6102', cstIcms: '00', aliquotaIcms: 18, cstPis: '01', aliquotaPis: 1.65, cstCofins: '01', aliquotaCofins: 7.6 });
      assert.equal(grupo.status, 201, JSON.stringify(grupo.corpo));
      const semGrupo = await emitir((await nova()).id);
      assert.match(String((semGrupo.corpo as { erro?: string }).erro), /sem grupo tributário/, 'regime normal exige o grupo');
      await comPlataforma(undefined, (trx) => trx.updateTable('estoqueProdutos').set({ grupoTributarioId: grupo.corpo.id }).where('id', '=', prod.corpo.id).execute());
      const normal = await emitir((await nova(10)).id);
      assert.equal(normal.corpo.situacao, 'autorizada', JSON.stringify(normal.corpo));
      const enviada = recebidas.at(-1)!;
      assert.ok(enviada.includes('<CRT>3</CRT>') && enviada.includes('<ICMS00><orig>0</orig><CST>00</CST><modBC>3</modBC><vBC>35.00</vBC><pICMS>18.0000</pICMS><vICMS>6.30</vICMS></ICMS00>'));
      assert.ok(enviada.includes('<IBSCBS><CST>000</CST><cClassTrib>000001</cClassTrib><gIBSCBS><vBC>25.46</vBC>'), 'IBSCBS: base sem ICMS, PIS e COFINS');
      assert.ok(enviada.includes('<IBSCBSTot><vBCIBSCBS>25.46</vBCIBSCBS>'));
      await comPlataforma(undefined, (trx) => trx.updateTable('tenants').set({ regime: 'simples' }).where('documento', '=', '11222333000181').execute());

      // Nada disso mexeu no estoque nem no financeiro
      assert.equal(await estoque(prod.corpo.id), estoqueAntes, 'estoque intacto');
      assert.equal(await lancamentosA(), lancAntes, 'nenhum lançamento financeiro');

      // Lista paginada com abas; outra empresa não vê
      const lista = (await chamar('GET', '/nfce?limite=50', tokA)).corpo as { ambiente: string; contagens: Record<string, number>; itens: Nfce[] };
      assert.equal(lista.ambiente, 'homologacao');
      assert.deepEqual(lista.contagens, { todos: 11, rascunho: 2, autorizada: 7, contingencia: 0, rejeitada: 0, cancelada: 2 }, JSON.stringify(lista.contagens));
      assert.equal((await chamar('GET', '/nfce?aba=autorizada', tokA)).corpo.total, 7);
      assert.equal((await chamar('GET', '/nfce', tokB)).corpo.total, 0);
      assert.equal((await chamar('GET', `/nfce/${daVenda.corpo.id}`, tokB)).status, 404);
    } finally {
      sefaz.close();
      delete process.env.NFCE_URL_SIMULADA;
    }
  });

  await passo('logs são imutáveis (a aplicação não altera nem exclui)', async () => {
    const { comPlataforma } = await import('../db/contexto.js');
    const { sql } = await import('kysely');
    const contar = (onde = '') => comPlataforma(undefined, async (trx) => Number((await sql.raw<{ n: string }>(`select count(*) as n from logs ${onde}`).execute(trx)).rows[0].n));
    const antes = await contar();
    // sql.raw (protocolo simples): o PGlite dos testes desloca as respostas após erro no protocolo estendido
    await comPlataforma(undefined, (trx) => sql.raw('delete from logs').execute(trx)).catch(() => undefined);
    await comPlataforma(undefined, (trx) => sql.raw("update logs set usuario_nome = 'x'").execute(trx)).catch(() => undefined);
    assert.equal(await contar(), antes);
    assert.equal(await contar("where usuario_nome = 'x'"), 0);
  });

  console.log(`\n${ok} verificações OK`);
} catch (e) {
  console.error(`\n✗ falhou após ${ok} verificações:`, e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  servidor.close();
  await pool.end();
}

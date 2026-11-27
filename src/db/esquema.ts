import type { ColumnType, Generated, Insertable, Selectable, Updateable } from 'kysely';

/*
 * Tipos das tabelas para o Kysely. Nomes em camelCase (o CamelCasePlugin converte para
 * snake_case no banco). Ao criar uma migração, declare a tabela aqui.
 */

/** Gerado pelo banco: opcional no insert, não muda no update */
type Auto<T> = ColumnType<T, T | undefined, never>;
/** numeric chega como string do driver pg; aceita number ao gravar */
type Decimal = ColumnType<string, number | string, number | string>;
/** date chega como string 'AAAA-MM-DD' (ver conexao.ts) */
type Data = string;

/** Colunas padrão de toda tabela de tenant (preenchidas pelos triggers do banco) */
interface ColunasTenant {
  id: Generated<string>;
  tenantId: Auto<string>;
  codigo: Auto<string>; // bigint chega como string
  criadoEm: Auto<Date>;
  atualizadoEm: Auto<Date>;
  criadoPor: Auto<string | null>;
  atualizadoPor: Auto<string | null>;
}

/** Campo personalizado da OS definido pela empresa */
export interface CampoOS {
  id: string;
  rotulo: string;
  tipo: 'texto' | 'numero';
  usarMascara: boolean;
  /** 9 = número, A = letra, * = letra ou número; o resto é fixo (ex.: AAA-9A99) */
  mascara: string;
}

export interface TenantsTabela {
  id: Generated<string>;
  codigo: Auto<string>;
  tipoPessoa: 'juridica' | 'fisica';
  documento: string;
  nome: string;
  razaoSocial: Generated<string>;
  inscricaoEstadual: Generated<string>;
  email: string;
  telefone: Generated<string>;
  cep: Generated<string>;
  logradouro: Generated<string>;
  numero: Generated<string>;
  complemento: Generated<string>;
  bairro: Generated<string>;
  cidade: Generated<string>;
  /** Código IBGE do município (cMun da NF-e); null = não informado */
  cidadeIbge: Generated<number | null>;
  uf: Generated<string>;
  situacao: Generated<'ativo' | 'suspenso' | 'cancelado'>;
  observacoes: Generated<string>;
  /** Dados da empresa preenchidos no ERP ("Configurar dados da empresa") */
  cnae: Generated<string>;
  dataFundacao: Generated<Data | null>;
  regime: Generated<RegimeTributacao>;
  optanteMei: Generated<boolean>;
  vendeProduto: Generated<boolean>;
  vendeServico: Generated<boolean>;
  /** Ramo de alimentação (restaurante, lanchonete, delivery): o Agente Rino-I.A escreve em tom de cardápio */
  vendeGourmet: Generated<boolean>;
  /** Campos personalizados da ordem de serviço (até 10) */
  osCampos: ColumnType<CampoOS[], string | undefined, string>;
  /** Frota de veículos no cadastro do cliente (oficinas) */
  habilitarFrota: Generated<boolean>;
  /** Itens do checklist do veículo impresso pela OS (com a frota habilitada) */
  osChecklist: ColumnType<string[], string | undefined, string>;
  /** Itens do checklist da moto */
  osChecklistMoto: ColumnType<string[], string | undefined, string>;
  /** Termos e garantia impressos na OS (HTML só com negrito e listas) */
  osTermos: Generated<string>;
  criadoEm: Auto<Date>;
  atualizadoEm: Auto<Date>;
}

/** simples = Simples Nacional; simples_excesso = Simples com excesso de receita bruta; normal = Regime Normal */
export type RegimeTributacao = 'simples' | 'simples_excesso' | 'normal';

/** Subclasses da CNAE (IBGE), ex.: 7312-2/00 */
export interface CnaesTabela {
  codigo: string;
  descricao: string;
}

export interface ProdutosTabela {
  id: Generated<string>;
  codigo: Generated<string>;
  nome: string;
  descricao: Generated<string>;
  ativo: Generated<boolean>;
  criadoEm: Auto<Date>;
  atualizadoEm: Auto<Date>;
}

export type Periodicidade = 'mensal' | 'trimestral' | 'semestral' | 'anual';

export interface PlanosTabela {
  id: Generated<string>;
  produtoId: string;
  nome: string;
  descricao: Generated<string>;
  valor: Decimal;
  periodicidade: Generated<Periodicidade>;
  limiteUsuarios: Generated<number>;
  /** Card em destaque ("Mais popular") */
  destaque: Generated<boolean>;
  /** Ordem dos cards */
  ordem: Generated<number>;
  ativo: Generated<boolean>;
  criadoEm: Auto<Date>;
  atualizadoEm: Auto<Date>;
}

/** Recurso de um produto (ex.: "Emissão de NF-e"); o plano marca os que inclui */
export interface RecursosTabela {
  id: Generated<string>;
  produtoId: string;
  nome: string;
  descricao: Generated<string>;
  ordem: Generated<number>;
  ativo: Generated<boolean>;
  criadoEm: Auto<Date>;
  atualizadoEm: Auto<Date>;
}

export interface PlanosRecursosTabela {
  planoId: string;
  recursoId: string;
}

export interface UsuariosPlataformaTabela {
  id: Generated<string>;
  nome: string;
  usuario: string;
  email: string | null;
  senhaHash: string;
  tipo: 'master' | 'operador';
  resetSenhaTokenHash: Generated<string | null>;
  resetSenhaExpiraEm: Generated<Date | null>;
  ativo: Generated<boolean>;
  criadoEm: Auto<Date>;
  atualizadoEm: Auto<Date>;
}

export interface ContratosTabela extends ColunasTenant {
  produtoId: string;
  planoId: string;
  valor: Decimal;
  dataInicio: Data;
  dataVencimento: Data;
  diaCobranca: number;
}

export interface UsuariosTabela extends ColunasTenant {
  nome: string;
  /** Login (único no sistema todo) */
  usuario: string;
  /** Boas-vindas e "Esqueci minha senha" */
  email: string;
  cpf: Generated<string>;
  celular: Generated<string>;
  perfil: Generated<'administrador' | 'usuario'>;
  /** Perfil de acesso (permissões); acompanha `perfil` (administrador ou não) */
  perfilAcessoId: Generated<string | null>;
  /** Recebe por e-mail as notificações das atividades */
  notificacoes: Generated<boolean>;
  /** null = usuário criado antes da senha obrigatória: define a senha pelo "Esqueci minha senha" */
  senhaHash: string | null;
  resetSenhaTokenHash: Generated<string | null>;
  resetSenhaExpiraEm: Generated<Date | null>;
  ativo: Generated<boolean>;
  /** % de comissão sobre os produtos vendidos (itens de produto da OS) */
  comissaoProdutos: ColumnType<string, number | string | undefined, number | string>;
  /** % de comissão sobre os serviços executados (itens de serviço da OS) */
  comissaoServicos: ColumnType<string, number | string | undefined, number | string>;
  /** Meta mensal: atingido o valor no mês, a comissão daquele tipo passa a ser o % da meta */
  metaServicosAtiva: Generated<boolean>;
  metaServicosValor: ColumnType<string, number | string | undefined, number | string>;
  metaServicosComissao: ColumnType<string, number | string | undefined, number | string>;
  metaProdutosAtiva: Generated<boolean>;
  metaProdutosValor: ColumnType<string, number | string | undefined, number | string>;
  metaProdutosComissao: ColumnType<string, number | string | undefined, number | string>;
}

export interface ContatoPessoa {
  nome: string;
  email: string;
  telefoneComercial: string;
  telefoneCelular: string;
  cargo: string;
}

export interface PessoasTabela extends ColunasTenant {
  tipoPessoa: Generated<'juridica' | 'fisica' | 'estrangeira'>;
  documento: Generated<string>;
  nome: string;
  razaoSocial: Generated<string>;
  cliente: Generated<boolean>;
  fornecedor: Generated<boolean>;
  transportadora: Generated<boolean>;
  /** Telefone comercial (só dígitos) */
  telefone: Generated<string>;
  inscricaoEstadual: Generated<string>;
  emails: Generated<string[]>;
  telefoneCelular: Generated<string>;
  whatsapp: Generated<string>;
  cobrancaEmails: Generated<string[]>;
  dataAbertura: Data | null;
  rg: Generated<string>;
  optanteSimples: Generated<boolean>;
  /** indIEDest da NF-e: '1' contribuinte, '2' isento, '9' não contribuinte */
  indicadorIe: Generated<'' | '1' | '2' | '9'>;
  inscricaoMunicipal: Generated<string>;
  inscricaoSuframa: Generated<string>;
  pais: Generated<string>;
  contatos: ColumnType<ContatoPessoa[], string | undefined, string>;
  cep: Generated<string>;
  logradouro: Generated<string>;
  numero: Generated<string>;
  complemento: Generated<string>;
  bairro: Generated<string>;
  cidade: Generated<string>;
  /** Código IBGE do município (cMun da NF-e); null = não informado */
  cidadeIbge: Generated<number | null>;
  uf: Generated<string>;
  observacoes: Generated<string>;
  ativo: Generated<boolean>;
}

export type AcaoLog = 'inclusao' | 'alteracao' | 'exclusao' | 'login' | 'login_falhou';

/** Logs de auditoria: gravados pelo trigger tg_log (0007) e, para login, por registrarLogin() */
export interface LogsTabela {
  id: Generated<string>; // bigint chega como string
  criadoEm: Auto<Date>;
  escopo: 'plataforma' | 'erp' | 'sistema';
  tenantId: string | null;
  usuarioId: string | null;
  usuarioNome: Generated<string>;
  usuarioLogin: Generated<string>;
  acao: AcaoLog;
  entidade: Generated<string>;
  registroId: Generated<string>;
  registroDescricao: Generated<string>;
  antes: ColumnType<Record<string, unknown> | null, string | null | undefined, never>;
  depois: ColumnType<Record<string, unknown> | null, string | null | undefined, never>;
}

/** App Electron cujas versões são publicadas no R2 (área /adm) */
export interface AppProjetosTabela {
  id: Generated<string>;
  nome: string;
  pasta: string;
  descricao: Generated<string>;
  versaoAtual: Generated<string | null>;
  criadoEm: Auto<Date>;
  atualizadoEm: Auto<Date>;
}

export type ArquivoVersao = { nome: string; tamanho: number };

export interface AppVersoesTabela {
  id: Generated<string>;
  projetoId: string;
  versao: string;
  notas: Generated<string>;
  /** jsonb: grave com JSON.stringify */
  arquivos: ColumnType<ArquivoVersao[], string, string>;
  latestYml: string;
  publicadaEm: ColumnType<Date, Date | string | undefined, never>;
  publicadaPor: string | null;
}

/** Credenciais da Integração Direta da Cora (um registro só, id = 1) */
export interface IntegracaoIaTabela {
  id: Generated<number>;
  provedor: 'gemini';
  modelo: string;
  /** Ver core/cifra.ts */
  chaveCifrada: string;
  chaveFinal: Generated<string>;
  atualizadoEm: Generated<Date>;
  atualizadoPor: string | null;
}

/** Renovação Beija-Flor: credenciais do painel de revenda e agendamento (um registro só, id = 1) */
export interface AutomacaoBeijaflorTabela {
  id: Generated<number>;
  usuario: string;
  /** Ver core/cifra.ts */
  senhaCifrada: string;
  agendamentoAtivo: Generated<boolean>;
  agendamentoDia: Generated<number>;
  /** HH:MM, horário de Brasília */
  agendamentoHora: Generated<string>;
  /** aaaa-mm da última execução agendada */
  agendamentoUltimoMes: string | null;
  atualizadoEm: Generated<Date>;
  atualizadoPor: string | null;
}

export type LogAutomacao = { hora: string; tipo: 'info' | 'sucesso' | 'aviso' | 'erro'; msg: string };

export interface AutomacaoBeijaflorExecucoesTabela {
  id: Generated<string>;
  origem: 'manual' | 'agendada';
  usuarioId: string | null;
  usuarioNome: Generated<string>;
  situacao: Generated<'executando' | 'concluida' | 'interrompida' | 'erro'>;
  novaData: Generated<string>;
  total: Generated<number>;
  atualizados: Generated<number>;
  pulados: Generated<number>;
  erros: Generated<number>;
  mensagem: Generated<string>;
  /** jsonb: grave com JSON.stringify */
  logs: ColumnType<LogAutomacao[], string | undefined, string>;
  iniciadaEm: Generated<Date>;
  finalizadaEm: Date | null;
}

export interface IntegracaoCoraTabela {
  id: Generated<number>;
  ambiente: 'stage' | 'producao';
  clientId: string;
  certificado: string;
  /** Ver core/cifra.ts */
  chavePrivadaCifrada: string;
  certificadoValidade: Date | null;
  multaPercentual: Decimal;
  jurosMensal: Decimal;
  /** Parte final (secreta) da URL do webhook */
  webhookSegredo: Generated<string | null>;
  webhookEndpointId: Generated<string | null>;
  webhookUrl: Generated<string | null>;
  atualizadoEm: Generated<Date>;
  atualizadoPor: string | null;
}

export type SituacaoCobranca = 'aberto' | 'pago' | 'atrasado' | 'cancelado';

/** Boleto emitido para um cliente (tabela de tenant) */
export interface CobrancasTabela extends ColunasTenant {
  contratoId: string | null;
  gateway: Generated<string>;
  gatewayId: string;
  ambiente: 'stage' | 'producao';
  descricao: Generated<string>;
  valor: Decimal;
  vencimento: Data;
  situacao: Generated<SituacaoCobranca>;
  urlBoleto: Generated<string>;
  linhaDigitavel: Generated<string>;
  pixCopiaCola: Generated<string>;
  valorPago: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  pagoEm: Generated<Data | null>;
  /** Última vez que a situação veio da Cora */
  consultadoEm: Generated<Date | null>;
}

/** Logo da empresa (PNG recortado); fora de tenants para não pesar o log */
export interface EmpresasMarcaTabela {
  empresaId: string;
  /** Logo do sistema (quadrada); opcional desde que existe a da etiqueta */
  imagem: Buffer | null;
  /** Logo da etiqueta de produto (PNG no formato dela, em geral preto e branco) */
  imagemEtiqueta: ColumnType<Buffer | null, Buffer | null | undefined, Buffer | null>;
  tipo: Generated<'image/png'>;
  atualizadoEm: Generated<Date>;
  atualizadoPor: string | null;
}

/** Foto de perfil do usuário do ERP (PNG 128 px) */
export interface UsuariosAvatarTabela {
  usuarioId: string;
  empresaId: string;
  imagem: Buffer;
  atualizadoEm: Generated<Date>;
}

/** Certificado A1 da empresa: arquivo e senha cifrados (core/cifra.ts) */
export interface CertificadosDigitaisTabela {
  empresaId: string;
  arquivoNome: string;
  pfxCifrado: string;
  senhaCifrada: string;
  titular: Generated<string>;
  cnpjTitular: Generated<string>;
  validoDe: Date;
  validoAte: Date;
  atualizadoEm: Generated<Date>;
  atualizadoPor: string | null;
}

/** Distribuição DF-e por empresa: último NSU e as esperas da SEFAZ */
export interface NfeDistribuicaoTabela {
  empresaId: string;
  ultNsu: Generated<string>;
  maxNsu: Generated<string>;
  proximaConsulta: Date | null;
  bloqueadoAte: Date | null;
  ultimaConsulta: Date | null;
  ultimoRetorno: Generated<string>;
  /** "Importar automaticamente as NF-e recebidas" (busca diária em segundo plano) */
  automatica: Generated<boolean>;
  /** Dia (Brasília) da última busca automática com retorno positivo */
  automaticaEm: Data | null;
  automaticaTentativa: Date | null;
  automaticaRetorno: Generated<string>;
}

/** NF-e emitida por fornecedor contra o CNPJ da empresa (resumo ou XML completo) */
export interface NotasRecebidasTabela {
  empresaId: string;
  chave: string;
  situacao: Generated<'resumo' | 'completa'>;
  cnpjEmitente: Generated<string>;
  nomeEmitente: Generated<string>;
  numero: Generated<string>;
  valor: Decimal;
  dataEmissao: Date | null;
  cancelada: Generated<boolean>;
  cienciaEm: Date | null;
  /** Última manifestação do destinatário (tpEvento) */
  manifestacao: Generated<'210200' | '210210' | '210220' | '210240' | null>;
  manifestacaoEm: Generated<Date | null>;
  manifestacaoJustificativa: Generated<string>;
  xml: Generated<string>;
  recebidaEm: Generated<Date>;
  atualizadoEm: Generated<Date>;
}

/** Perfil de acesso do ERP (por empresa): lista de permissões; o Administrador tem tudo */
export interface PerfisAcessoTabela extends ColunasTenant {
  nome: string;
  administrador: Generated<boolean>;
  /** text[]: ids das permissões (ex.: 'fin.pagar') */
  permissoes: ColumnType<string[], string[] | undefined, string[]>;
}

/** IBPT: carga tributária aproximada por NCM/NBS/LC 116 e UF (compartilhada por todas as empresas) */
export interface IbptTabela {
  uf: string;
  codigo: string;
  ex: Generated<string>;
  /** 0 = NCM, 1 = NBS, 2 = LC 116 */
  tipo: number;
  descricao: Generated<string>;
  nacionalFederal: Decimal;
  importadosFederal: Decimal;
  estadual: Decimal;
  municipal: Decimal;
  vigenciaInicio: Data | null;
  vigenciaFim: Data | null;
  versao: Generated<string>;
  fonte: Generated<string>;
}

/** cClassTrib do IBS/CBS (nacional, compartilhada) */
export interface CclasstribTabela {
  codigo: string;
  cst: string;
  descricaoCst: Generated<string>;
  descricao: Generated<string>;
  pRedIbs: Decimal;
  pRedCbs: Decimal;
  tipoAliquota: Generated<string>;
  indNfe: Generated<boolean>;
  indNfce: Generated<boolean>;
  inicioVigencia: Data | null;
  fimVigencia: Data | null;
  link: Generated<string>;
  dados: ColumnType<Record<string, unknown>, string, string>;
}

export type TabelaCodigoFiscal = 'cfop' | 'csosn' | 'cst_icms' | 'cst_ipi' | 'cst_pis' | 'cst_cofins';

/** CFOP, CSOSN e CSTs (compartilhados; alimentam os combos do ERP) */
export interface CodigosFiscaisTabela {
  tabela: TabelaCodigoFiscal;
  codigo: string;
  descricao: Generated<string>;
  uso: Generated<'entrada' | 'saida' | 'ambos'>;
  vigenciaInicio: Generated<Data>;
  vigenciaFim: Data | null;
}

export interface TabelasFiscaisSincTabela {
  tabela: 'ibpt' | 'cclasstrib' | 'municipios' | 'cest' | Exclude<TabelaCodigoFiscal, 'csosn'>;
  uf: Generated<string>;
  versao: Generated<string>;
  total: Generated<number>;
  vigenciaFim: Data | null;
  sincronizadoEm: Date | null;
  sincronizadoPor: string | null;
  erro: Generated<string>;
  erroEm: Date | null;
  hash: Generated<string>;
  versaoData: Data | null;
}

export type TipoContaFinanceira = 'corrente' | 'caixinha' | 'cofre' | 'cartao' | 'investimento' | 'poupanca' | 'recebimento' | 'aplicacao' | 'outras';

/** Contas financeiras da empresa (onde o dinheiro está); 'caixa'/'cofre' = contas de sistema da frente de caixa */
export interface ContasFinanceirasTabela extends ColunasTenant {
  tipo: TipoContaFinanceira;
  nome: string;
  sistema: Generated<'' | 'caixa' | 'cofre'>;
  padrao: Generated<boolean>;
  ativo: Generated<boolean>;
  banco: Generated<string>;
  agencia: Generated<string>;
  numeroConta: Generated<string>;
  modalidade: Generated<'' | 'PJ' | 'PF'>;
  integracao: Generated<'manual' | 'automatica'>;
  inicioLancamentos: Generated<Data>;
  saldoInicial: ColumnType<string, number | string | undefined, number | string>;
  cartaoUltimos4: Generated<string>;
  cartaoBandeira: Generated<string>;
  cartaoEmissor: Generated<string>;
  cartaoContaPagamentoId: string | null;
  cartaoDiaFechamento: number | null;
  cartaoDiaVencimento: number | null;
  contaVinculadaId: string | null;
  empresaRecebimento: Generated<string>;
  /** Caixinha usada como caixa da frente de caixa (a conta de sistema "Caixa Diário" sempre é) */
  frenteCaixa: Generated<boolean>;
}

/** Usuários que podem operar um caixa (sem nenhum = todos) */
export interface ContaCaixaUsuariosTabela extends ColunasTenant {
  contaId: string;
  usuarioId: string;
}

/** Abertura de um caixa até o fechamento (só uma aberta por caixa) */
export interface CaixaSessoesTabela extends ColunasTenant {
  contaId: string;
  abertaEm: Generated<Date>;
  abertaPor: string | null;
  valorInicial: ColumnType<string, number | string | undefined, number | string>;
  fechadaEm: Date | null;
  fechadaPor: string | null;
  conferido: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  sistema: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  /** Dinheiro deixado na gaveta no fechamento (base da próxima abertura) */
  deixado: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  /** Conferência por forma no fechamento */
  conferencia: ColumnType<LinhaConferencia[], string | undefined, string>;
  /** Lançamentos (quebra/sobra) e movimentos (retirada) gerados no fechamento */
  ajustes: ColumnType<{ lancamentos?: string[]; movimentos?: string[]; deixadoAnterior?: number }, string | undefined, string>;
}

export interface LinhaConferencia {
  chave: string;
  nome: string;
  sistema: number;
  conferido: number;
  diferenca: number;
}

/** Dinheiro que muda de conta (não é receita nem despesa); hoje gerada pelo suprimento/sangria do caixa */
export interface TransferenciasTabela extends ColunasTenant {
  data: Data;
  contaOrigemId: string;
  contaDestinoId: string;
  valor: ColumnType<string, number | string, number | string>;
  descricao: string;
  observacao: Generated<string>;
  caixaMovimentoId: string | null;
}

export type TipoMovCaixa = 'abertura' | 'suprimento' | 'sangria' | 'venda' | 'recebimento' | 'devolucao' | 'a_prazo';
export type GrupoMovCaixa = 'dinheiro' | 'credito' | 'debito' | 'pix' | 'outros';

export interface CaixaMovimentosTabela extends ColunasTenant {
  sessaoId: string;
  data: Generated<Date>;
  tipo: TipoMovCaixa;
  grupo: Generated<GrupoMovCaixa>;
  descricao: string;
  observacao: Generated<string>;
  valor: ColumnType<string, number | string, number | string>;
  formaPagamentoId: string | null;
  contaId: string | null;
  origem: Generated<'manual' | 'pdv' | 'ordem_servico'>;
  origemId: Generated<string>;
  lancamentoId: string | null;
  /** Parcela do lançamento paga por este recebimento (ou devolvida) */
  parcelaNumero: number | null;
  /** Devolução: despesa lançada hoje para devolver o valor */
  estornoLancamentoId: string | null;
}

/** Formas de pagamento: conta onde o valor cai (null = conta padrão) e meio de pagamento da NF-e (tPag) */
export interface FormasPagamentoTabela extends ColunasTenant {
  nome: string;
  meioNfe: Generated<string>;
  contaFinanceiraId: string | null;
  ativo: Generated<boolean>;
  sistema: Generated<boolean>;
  ordem: Generated<number>;
  prazoDias: Generated<number>;
  maxParcelas: Generated<number>;
  taxaAdministrativa: Generated<string>;
  geraQuitado: Generated<boolean>;
  ocultarVenda: Generated<boolean>;
  permitePos: Generated<boolean>;
  ocultarCardapio: Generated<boolean>;
  autoNfce: Generated<boolean>;
}

/** Estados (tabela pública fixa; código IBGE de 2 dígitos) */
export interface EstadosTabela {
  codigo: number;
  sigla: string;
  nome: string;
  regiao: string;
}

/** Municípios do IBGE (tabela pública) */
export interface MunicipiosTabela {
  codigo: number;
  nome: string;
  uf: string;
}

/** CEST do Convênio ICMS 142/18 (tabela pública); ncms = NCM/SH do convênio, só dígitos (podem ser prefixos) */
export interface CestTabela {
  codigo: string;
  segmento: Generated<string>;
  descricao: Generated<string>;
  ncms: Generated<string[]>;
  noSped: Generated<boolean>;
}

/** Plano de contas da empresa (árvore); dre = categoria do plano padrão */
export interface CategoriasFinanceirasTabela extends ColunasTenant {
  tipo: 'receita' | 'despesa';
  nome: string;
  paiId: string | null;
  dre: Generated<boolean>;
}

/** Categoria de cada operação automática (fretes, juros, multas…) */
export interface CategoriasPadraoTabela extends ColunasTenant {
  operacao: string;
  categoriaId: string | null;
}

/** Centros de custo da empresa */
/** Percentual com valor padrão no banco (pode faltar no insert) */
type Percentual = ColumnType<string, number | string | undefined, number | string>;

/** Grupo tributário: a tributação que os produtos usam (CFOP, CST/CSOSN, PIS, COFINS, IPI e alíquotas) */
export interface GruposTributariosTabela extends ColunasTenant {
  nome: string;
  cfopInterno: Generated<string>;
  cfopExterno: Generated<string>;
  csosn: Generated<string>;
  cstIcms: Generated<string>;
  aliquotaIcms: Percentual;
  cstPis: Generated<string>;
  aliquotaPis: Percentual;
  cstCofins: Generated<string>;
  aliquotaCofins: Percentual;
  cstIpi: Generated<string>;
  aliquotaIpi: Percentual;
  mva: Percentual;
  reducaoIcms: Percentual;
  aliquotaIcmsSt: Percentual;
  reducaoIcmsSt: Percentual;
  aliquotaFcp: Percentual;
  ativo: Generated<boolean>;
}

export interface CentrosCustoTabela extends ColunasTenant {
  nome: string;
  codigoCentro: Generated<string>;
  ativo: Generated<boolean>;
}

type Dinheiro = ColumnType<string, number | string, number | string>;

/** Lançamento financeiro (contas a pagar = despesa; contas a receber = receita) */
export interface LancamentosTabela extends ColunasTenant {
  tipo: 'despesa' | 'receita';
  pessoaId: string | null;
  competencia: Data;
  descricao: string;
  valor: Dinheiro;
  categoriaId: string | null;
  centroId: string | null;
  rateio: Generated<boolean>;
  codigoReferencia: Generated<string>;
  repetir: Generated<boolean>;
  recorrencia: ColumnType<Record<string, unknown> | null, string | null, string | null>;
  parcelamento: Generated<number>;
  intervaloDias: Generated<number>;
  formaPagamentoId: string | null;
  contaId: string | null;
  observacoes: Generated<string>;
  anexos: ColumnType<unknown[], string | undefined, string>;
  origem: Generated<'manual' | 'compra' | 'ordem_servico' | 'importacao' | 'caixa' | 'pdv'>;
}

export interface LancamentoRateiosTabela extends ColunasTenant {
  lancamentoId: string;
  ordem: number;
  categoriaId: string;
  centroId: string | null;
  valor: Dinheiro;
}

export interface LancamentoParcelasTabela extends ColunasTenant {
  lancamentoId: string;
  numero: number;
  vencimento: Data;
  previsao: Data;
  valor: Dinheiro;
  agendado: Generated<boolean>;
  formaPagamentoId: string | null;
  contaId: string | null;
  descricao: string | null;
  observacoes: Generated<string>;
  anexos: ColumnType<unknown[], string | undefined, string>;
  /** Saldo marcado como perda ("Marcar como perda" em Contas a receber) */
  perda: ColumnType<string, number | string | undefined, number | string>;
}

/** Pagamento/recebimento de uma parcela (várias por parcela = pagamento parcial) */
export interface ParcelaBaixasTabela extends ColunasTenant {
  parcelaId: string;
  data: Data;
  valor: Dinheiro;
  juros: ColumnType<string, number | string | undefined, number | string>;
  multa: ColumnType<string, number | string | undefined, number | string>;
  desconto: ColumnType<string, number | string | undefined, number | string>;
  contaId: string;
  formaPagamentoId: string | null;
}

/** Arquivo anexado (conteúdo no bucket privado do R2) */
export interface ArquivosTabela extends ColunasTenant {
  nome: string;
  tipoMime: string;
  tamanho: number;
  chave: string;
}

/** Veículo da frota do cliente: valores dos campos personalizados da OS (chave = id do campo) */
export interface PessoaVeiculosTabela extends ColunasTenant {
  pessoaId: string;
  valores: ColumnType<Record<string, string>, string | undefined, string>;
}

export interface DocumentosImportadosTabela extends ColunasTenant {
  arquivoId: string | null;
  nomeArquivo: string;
  tipoMime: string;
  situacao: Generated<'processando' | 'pronto' | 'erro' | 'resolvido'>;
  erro: Generated<string>;
  /** core/ia.ts: ExtracaoDocumento */
  extracao: unknown | null;
  tipoLancamento: Generated<'despesa' | 'receita'>;
  pessoaId: string | null;
  formaPagamentoId: string | null;
  lancamentoId: string | null;
  enviadoPorNome: Generated<string>;
}

/** Conta padrão de cada operação automática (migração 0045) */
export interface ContasPadraoTabela extends ColunasTenant {
  operacao: 'recebimentos' | 'pagamentos' | 'suprimento' | 'sangria';
  contaId: string | null;
}

/** Compra (cotação, pedido ou compra): colunas com regra/busca/ordenação; o resto em `dados` (migração 0073) */
export interface ComprasTabela extends ColunasTenant {
  numero: number;
  movimento: Generated<'cotacao' | 'pedido' | 'compra'>;
  tipoCompra: Generated<string>;
  fornecedorId: string | null;
  fornecedorNome: Generated<string>;
  nf: Generated<string>;
  referencia: Generated<string>;
  chaveNfe: string | null;
  dataCompra: Data;
  dataRecebimento: Data | null;
  total: ColumnType<string, number | string | undefined, number | string>;
  despesaId: string | null;
  /** Quando foi lançada no sistema (a importada do navegador mantém a data dela) */
  lancadaEm: Generated<Date>;
  dados: ColumnType<Record<string, unknown>, string | undefined, string>;
}

/** Ordem de serviço: colunas com regra/busca; o resto da OS em `dados` (migração 0044) */
export interface OrdensServicoTabela extends ColunasTenant {
  numero: number;
  situacao: Generated<'aberta' | 'andamento' | 'concluida' | 'cancelada'>;
  clienteId: string | null;
  dataInicio: Data;
  dataConclusao: Data | null;
  receitaId: string | null;
  dados: ColumnType<Record<string, unknown>, string, string>;
}

/** Venda da frente de caixa (PDV) — migração 0087 */
export interface VendasPdvTabela extends ColunasTenant {
  numero: number;
  sessaoId: string;
  clienteId: string | null;
  total: ColumnType<string, number, number>;
  nfce: Generated<'rascunho' | 'emitida' | 'cancelada'>;
  receitaId: string | null;
  dados: ColumnType<Record<string, unknown>, string, string>;
  /** Consumo de estoque aplicado pela venda (migração 0088) */
  consumo: ColumnType<{ produtoId: string; gradeId: string | null; quantidade: number }[], string | undefined, string>;
}

/** Orçamento de serviço: réplica da OS sem faturamento nem estoque; vira OS (os_id) — migração 0078 */
export interface OrcamentosServicoTabela extends ColunasTenant {
  numero: number;
  situacao: Generated<'aberto' | 'aprovado' | 'recusado' | 'convertido'>;
  clienteId: string | null;
  data: Data;
  validade: Data | null;
  osId: string | null;
  dados: ColumnType<Record<string, unknown>, string, string>;
}

/** Cadastro de serviços (OS e orçamento) */
export interface ServicosTabela extends ColunasTenant {
  descricao: string;
  codigoInterno: Generated<string>;
  tipo: Generated<'prestado' | 'tomado' | 'prestado_tomado'>;
  valor: Decimal;
  custo: Decimal;
  ativo: Generated<boolean>;
}

/** Configuração de emissão de NF-e e NFC-e (uma linha por empresa; CSC cifrado) */
export interface ConfiguracaoNotasTabela extends ColunasTenant {
  nfe: ColumnType<Record<string, unknown> | null, string | null | undefined, string | null>;
  nfce: ColumnType<Record<string, unknown> | null, string | null | undefined, string | null>;
  nfceCscCifrado: ColumnType<string | null, string | null | undefined, string | null>;
  /** NFS-e: ambiente, série, último número da DPS por ambiente, regimes, serviço e alíquota padrão (null = não configurada) */
  nfse: ColumnType<Record<string, unknown> | null, string | null | undefined, string | null>;
}

type TextoNulo = ColumnType<string | null, string | null | undefined, string | null>;
type DataNula = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;

/** NFC-e (0100): documento próprio (itens e pagamentos em `dados`), da venda do PDV ou avulsa */
export interface NfceTabela extends ColunasTenant {
  vendaId: TextoNulo;
  pdvInstaladoId: TextoNulo;
  /** 1 = produção, 2 = homologação */
  ambiente: number;
  situacao: Generated<'rascunho' | 'processando' | 'autorizada' | 'rejeitada' | 'contingencia' | 'cancelada' | 'denegada' | 'inutilizada'>;
  serie: ColumnType<number | null, number | null | undefined, number | null>;
  /** bigint chega como string */
  numero: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  codigoNumerico: TextoNulo;
  tpEmis: Generated<number>;
  chaveAcesso: TextoNulo;
  chaveOnline: TextoNulo;
  xmlOnline: TextoNulo;
  clienteId: TextoNulo;
  clienteNome: Generated<string>;
  documentoConsumidor: Generated<string>;
  total: ColumnType<string, number | string | undefined, number | string>;
  dados: ColumnType<unknown, string | undefined, string>;
  xml: TextoNulo;
  xmlAutorizado: TextoNulo;
  xmlCancelamento: TextoNulo;
  xmlInutilizacao: TextoNulo;
  protocolo: TextoNulo;
  qrCode: TextoNulo;
  urlChave: TextoNulo;
  dataEmissao: DataNula;
  dataAutorizacao: DataNula;
  contingenciaEm: DataNula;
  justificativaContingencia: TextoNulo;
  tentativas: Generated<number>;
  proximaTentativaEm: DataNula;
  mensagens: ColumnType<unknown[], string | undefined, string>;
}

/** NFS-e (padrão nacional): rascunho → emitida na Sefin Nacional (autorizada ou rejeitada) → cancelada */
export interface NfseTabela extends ColunasTenant {
  /** 1 = produção, 2 = homologação (produção restrita) */
  ambiente: number;
  situacao: Generated<'rascunho' | 'processando' | 'autorizada' | 'rejeitada' | 'cancelada'>;
  serie: string | null;
  numeroDps: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  dataCompetencia: Data;
  clienteId: string | null;
  clienteNome: Generated<string>;
  ordemServicoId: string | null;
  valor: ColumnType<string, number | string | undefined, number | string>;
  /** jsonb: grave com JSON.stringify */
  dados: ColumnType<Record<string, unknown>, string | undefined, string>;
  chaveAcesso: string | null;
  numeroNfse: string | null;
  dataEmissao: Date | null;
  dataAutorizacao: Date | null;
  xmlDps: string | null;
  xmlNfse: string | null;
  xmlCancelamento: string | null;
  mensagens: ColumnType<{ codigo: string; descricao: string; complemento?: string; tipo?: 'erro' | 'alerta' }[], string | undefined, string>;
}

/** Integração instalada na Loja de aplicativos (uma linha por aplicativo da empresa) */
export interface IntegracoesTabela extends ColunasTenant {
  app: string;
  ativo: Generated<boolean>;
  /** jsonb: grave com JSON.stringify */
  config: ColumnType<Record<string, unknown>, string | undefined, string>;
  /** Credencial cifrada (core/cifra.ts); nunca volta para o navegador */
  segredoCifrado: ColumnType<string | null, string | null | undefined, string | null>;
}

/** Etiqueta da balança (0095): como ler o EAN-13 da etiqueta (posições a partir de 1; o 13º é o verificador) */
export interface ConfiguracaoEtiquetaBalancaTabela extends ColunasTenant {
  prefixo: Generated<string>;
  conteudo: Generated<'preco' | 'peso'>;
  campo: Generated<'codigo-balanca' | 'codigo'>;
  posicaoCodigo: Generated<number>;
  tamanhoCodigo: Generated<number>;
  posicaoValor: Generated<number>;
  tamanhoValor: Generated<number>;
}

/** Balanças da empresa (0095): modelo e as pastas dos arquivos e do software da balança */
export interface BalancasTabela extends ColunasTenant {
  nome: string;
  modelo: string;
  diretorioArquivos: Generated<string>;
  diretorioSoftware: Generated<string>;
  ativo: Generated<boolean>;
}

/** PDVs instalados (0099): frente de caixa do aplicativo Electron, com série de NFC-e própria e vínculo com a máquina */
export interface PdvsInstaladosTabela extends ColunasTenant {
  nome: string;
  serie: number;
  /** bigint chega como string */
  ultimoNumero: ColumnType<string, number | string | undefined, number | string>;
  ativo: Generated<boolean>;
  tokenHash: ColumnType<string | null, string | null | undefined, string | null>;
  maquinaId: ColumnType<string | null, string | null | undefined, string | null>;
  maquinaNome: ColumnType<string | null, string | null | undefined, string | null>;
  maquinaSistema: ColumnType<string | null, string | null | undefined, string | null>;
  appVersao: ColumnType<string | null, string | null | undefined, string | null>;
  vinculadoEm: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  vinculadoPor: ColumnType<string | null, string | null | undefined, string | null>;
  ultimoContatoEm: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  primeiraInstalacaoEm: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

/** Cobrança Pix com QR Code gerada num provedor (frente de caixa) */
export interface CobrancasPixTabela extends ColunasTenant {
  provedor: string;
  idExterno: ColumnType<string | null, string | null | undefined, string | null>;
  referencia: ColumnType<string | null, string | null | undefined, string | null>;
  /** numeric chega como string */
  valor: ColumnType<string, number | string, number | string>;
  descricao: ColumnType<string | null, string | null | undefined, string | null>;
  situacao: ColumnType<'pendente' | 'pago' | 'cancelado' | 'expirado' | 'recusado' | 'devolvido', string | undefined, string>;
  copiaCola: ColumnType<string | null, string | null | undefined, string | null>;
  expiraEm: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  pagoEm: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

/** Configurações da frente de caixa (PDV): uma linha por empresa */
export interface ConfiguracaoPdvTabela extends ColunasTenant {
  permitirAlterarValor: Generated<boolean>;
  /** Venda acima de exigirCpfAcima só finaliza com CPF/CNPJ do cliente */
  exigirCpf: Generated<boolean>;
  exigirCpfAcima: ColumnType<string, number | string | undefined, number | string>;
  vendedorPadraoId: ColumnType<string | null, string | null | undefined, string | null>;
  clientePadraoId: ColumnType<string | null, string | null | undefined, string | null>;
}

/** Favoritos do usuário: menus (chave = rota) e relatórios (chave = nome) */
export interface FavoritosUsuarioTabela extends ColunasTenant {
  usuarioId: string;
  tipo: 'menu' | 'relatorio';
  chave: string;
  rotulo: Generated<string>;
}

/** Agendador de relatórios: envio por e-mail (PDF) com recorrência */
export interface AgendamentosRelatorioTabela extends ColunasTenant {
  nome: string;
  relatorios: ColumnType<{ relatorio: string; tipoPeriodo: string; periodo: string }[], string, string>;
  recorrencia: ColumnType<Record<string, unknown>, string, string>;
  horario: Generated<string>;
  emails: ColumnType<string[], string, string>;
  mensagem: Generated<string>;
  ativo: Generated<boolean>;
  inicio: Generated<Data>;
  proximoEnvio: Date | null;
  ultimoEnvio: Date | null;
}

export interface AgendamentosRelatorioEnviosTabela extends ColunasTenant {
  agendamentoId: string;
  manual: Generated<boolean>;
  situacao: 'enviado' | 'erro';
  mensagem: Generated<string>;
}

/* ---------- Estoque: cadastros e produtos ---------- */

export interface EstoqueCategoriasTabela extends ColunasTenant {
  nome: string;
  ativo: Generated<boolean>;
}

export interface EstoqueUnidadesTabela extends ColunasTenant {
  sigla: string;
  descricao: string;
  ativo: Generated<boolean>;
}

/** Conversão de unidade da empresa: 1 unidadeCompra = fator unidadeVenda (rótulos "Descrição (SIGLA)") */
export interface EstoqueConversoesTabela extends ColunasTenant {
  unidadeCompra: string;
  fator: ColumnType<string, number | string, number | string>;
  unidadeVenda: string;
}

export interface EstoqueMarcasTabela extends ColunasTenant {
  nome: string;
  ativo: Generated<boolean>;
}

/** Variação da empresa (Tamanho, Cor, Tamanho pizza…); tipo pizza: rateia sabores e prefixo dos sabores */
export interface EstoqueVariacoesTabela extends ColunasTenant {
  descricao: string;
  rateiaSabores: Generated<boolean>;
  prefixo: Generated<string>;
}

export interface EstoqueVariacaoOpcoesTabela extends ColunasTenant {
  variacaoId: string;
  nome: string;
  ordem: Generated<number>;
  qtdSabores: Generated<number>;
}

type DecimalNulo = ColumnType<string | null, number | string | null | undefined, number | string | null>;
type Json<T> = ColumnType<T, string | undefined, string>;

export interface EstoqueProdutosTabela extends ColunasTenant {
  nome: string;
  formato: Generated<'simples' | 'variacao' | 'kit' | 'materia-prima' | 'uso-consumo'>;
  valor: Percentual;
  estoque: Percentual;
  ativo: Generated<boolean>;
  ean: Generated<string>;
  unidade: Generated<string>;
  categoriaId: string | null;
  marcaId: string | null;
  centroId: string | null;
  custoMedio: DecimalNulo;
  custoUltimaCompra: DecimalNulo;
  custoAtual: DecimalNulo;
  metodoPreco: 'markup' | 'margem' | 'manual' | null;
  markup: DecimalNulo;
  margemDesejada: DecimalNulo;
  despesasVenda: DecimalNulo;
  /** Estoque mínimo e máximo (null = não informado) */
  estoqueMinimo: DecimalNulo;
  estoqueMaximo: DecimalNulo;
  controlaEstoque: Generated<boolean>;
  fichaTecnica: ColumnType<unknown | null, string | null | undefined, string | null>;
  /** Kit: itens da composição (produto simples ou variação = linha da grade) */
  kit: Json<unknown[]>;
  ncm: Generated<string>;
  cest: Generated<string>;
  cclasstrib: Generated<string>;
  grupoTributarioId: string | null;
  fotos: Json<unknown[]>;
  descricao: Generated<string>;
  conversaoAtiva: Generated<boolean>;
  conversoes: Json<unknown[]>;
  /** Vínculos com fornecedores (código do produto na nota, conversão e variação de cada um) */
  fornecedores: ColumnType<unknown[], string | undefined, string>;
  /** Balança (0094): código (PLU, único na empresa), peso/peça, validade em dias e tara em kg */
  codigoBalanca: number | null;
  balancaTipo: 'peso' | 'peca' | null;
  balancaValidadeDias: number | null;
  balancaTara: DecimalNulo;
}

/** Grade do produto com variação: uma linha por combinação (EAN, preço, custos e saldo de cada uma) */
export interface EstoqueProdutoGradeTabela extends ColunasTenant {
  produtoId: string;
  opcao1Id: string;
  opcao2Id: string | null;
  ean: Generated<string>;
  custoAtual: DecimalNulo;
  valor: Percentual;
  valorManual: Generated<boolean>;
  estoque: Percentual;
  custoMedio: DecimalNulo;
  custoUltimaCompra: DecimalNulo;
  ativo: Generated<boolean>;
  /** Ficha técnica da variação (insumos e rendimento) */
  fichaTecnica: ColumnType<unknown | null, string | null | undefined, string | null>;
}

/** Modelo de etiqueta de produto: folha, etiqueta, espaçamento e margens (mm) e o desenho dos campos */
export interface EtiquetaModelosTabela extends ColunasTenant {
  descricao: string;
  folhaLargura: Decimal;
  folhaAltura: Decimal;
  etiquetaLargura: Decimal;
  etiquetaAltura: Decimal;
  espacoHorizontal: Percentual;
  espacoVertical: Percentual;
  margemSuperior: Percentual;
  margemEsquerda: Percentual;
  campos: Json<unknown[]>;
  ativo: Generated<boolean>;
}

/** Movimentação manual de estoque: uma linha por produto; as salvas juntas dividem o grupoId */
export interface EstoqueMovimentacoesTabela extends ColunasTenant {
  grupoId: string;
  tipo: 'entrada' | 'saida';
  data: Data;
  descricao: Generated<string>;
  produtoId: string;
  gradeId: string | null;
  quantidade: Percentual;
}

/**
 * Extrato de estoque (migração 0097): uma linha por produto (ou linha da grade) que cada documento mexe — compra, venda
 * do PDV, OS, movimentação manual ou o saldo anterior ao extrato. A soma das linhas é o saldo.
 */
export interface EstoqueExtratoTabela extends ColunasTenant {
  origem: 'compra' | 'venda_pdv' | 'ordem_servico' | 'movimentacao' | 'implantacao';
  origemId: string | null;
  documento: Generated<string>;
  descricao: Generated<string>;
  data: Data;
  momento: Date;
  produtoId: string;
  gradeId: string | null;
  /** + entrada, − saída */
  quantidade: Percentual;
  custoUnitario: Percentual | null;
  custoMedio: Percentual | null;
}

export interface EstoqueProdutoVariacoesTabela extends ColunasTenant {
  produtoId: string;
  posicao: number;
  variacaoId: string;
}

export interface EstoqueProdutoOpcoesTabela extends ColunasTenant {
  produtoId: string;
  opcaoId: string;
}

export interface Banco {
  tenants: TenantsTabela;
  produtos: ProdutosTabela;
  planos: PlanosTabela;
  recursos: RecursosTabela;
  planosRecursos: PlanosRecursosTabela;
  integracaoCora: IntegracaoCoraTabela;
  integracaoIa: IntegracaoIaTabela;
  automacaoBeijaflor: AutomacaoBeijaflorTabela;
  automacaoBeijaflorExecucoes: AutomacaoBeijaflorExecucoesTabela;
  cobrancas: CobrancasTabela;
  cnaes: CnaesTabela;
  empresasMarca: EmpresasMarcaTabela;
  usuariosAvatar: UsuariosAvatarTabela;
  certificadosDigitais: CertificadosDigitaisTabela;
  nfeDistribuicao: NfeDistribuicaoTabela;
  notasRecebidas: NotasRecebidasTabela;
  perfisAcesso: PerfisAcessoTabela;
  ibpt: IbptTabela;
  cclasstrib: CclasstribTabela;
  tabelasFiscaisSinc: TabelasFiscaisSincTabela;
  codigosFiscais: CodigosFiscaisTabela;
  contasFinanceiras: ContasFinanceirasTabela;
  formasPagamento: FormasPagamentoTabela;
  estados: EstadosTabela;
  municipios: MunicipiosTabela;
  cest: CestTabela;
  categoriasFinanceiras: CategoriasFinanceirasTabela;
  categoriasPadrao: CategoriasPadraoTabela;
  centrosCusto: CentrosCustoTabela;
  gruposTributarios: GruposTributariosTabela;
  estoqueCategorias: EstoqueCategoriasTabela;
  estoqueUnidades: EstoqueUnidadesTabela;
  estoqueMarcas: EstoqueMarcasTabela;
  estoqueConversoes: EstoqueConversoesTabela;
  estoqueVariacoes: EstoqueVariacoesTabela;
  estoqueVariacaoOpcoes: EstoqueVariacaoOpcoesTabela;
  estoqueProdutos: EstoqueProdutosTabela;
  estoqueProdutoVariacoes: EstoqueProdutoVariacoesTabela;
  estoqueProdutoOpcoes: EstoqueProdutoOpcoesTabela;
  estoqueProdutoGrade: EstoqueProdutoGradeTabela;
  estoqueMovimentacoes: EstoqueMovimentacoesTabela;
  estoqueExtrato: EstoqueExtratoTabela;
  nfse: NfseTabela;
  nfce: NfceTabela;
  etiquetaModelos: EtiquetaModelosTabela;
  lancamentos: LancamentosTabela;
  lancamentoRateios: LancamentoRateiosTabela;
  lancamentoParcelas: LancamentoParcelasTabela;
  parcelaBaixas: ParcelaBaixasTabela;
  arquivos: ArquivosTabela;
  documentosImportados: DocumentosImportadosTabela;
  pessoaVeiculos: PessoaVeiculosTabela;
  contaCaixaUsuarios: ContaCaixaUsuariosTabela;
  caixaSessoes: CaixaSessoesTabela;
  ordensServico: OrdensServicoTabela;
  vendasPdv: VendasPdvTabela;
  orcamentosServico: OrcamentosServicoTabela;
  servicos: ServicosTabela;
  favoritosUsuario: FavoritosUsuarioTabela;
  configuracaoNotas: ConfiguracaoNotasTabela;
  configuracaoPdv: ConfiguracaoPdvTabela;
  integracoes: IntegracoesTabela;
  configuracaoEtiquetaBalanca: ConfiguracaoEtiquetaBalancaTabela;
  balancas: BalancasTabela;
  pdvsInstalados: PdvsInstaladosTabela;
  cobrancasPix: CobrancasPixTabela;
  compras: ComprasTabela;
  agendamentosRelatorio: AgendamentosRelatorioTabela;
  agendamentosRelatorioEnvios: AgendamentosRelatorioEnviosTabela;
  contasPadrao: ContasPadraoTabela;
  caixaMovimentos: CaixaMovimentosTabela;
  transferencias: TransferenciasTabela;
  usuariosPlataforma: UsuariosPlataformaTabela;
  contratos: ContratosTabela;
  usuarios: UsuariosTabela;
  pessoas: PessoasTabela;
  logs: LogsTabela;
  appProjetos: AppProjetosTabela;
  appVersoes: AppVersoesTabela;
}

export type Tenant = Selectable<TenantsTabela>;
export type Produto = Selectable<ProdutosTabela>;
export type Plano = Selectable<PlanosTabela>;
export type Recurso = Selectable<RecursosTabela>;
export type UsuarioPlataforma = Selectable<UsuariosPlataformaTabela>;
export type Contrato = Selectable<ContratosTabela>;
export type Usuario = Selectable<UsuariosTabela>;
export type Pessoa = Selectable<PessoasTabela>;
export type AppProjeto = Selectable<AppProjetosTabela>;
export type AppVersao = Selectable<AppVersoesTabela>;
export type NovaPessoa =Insertable<PessoasTabela>;
export type PessoaAlteracao = Updateable<PessoasTabela>;

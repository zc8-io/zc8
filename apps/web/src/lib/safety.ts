import { apiFetch } from "./api";
import { API_URL } from "@/lib/host";
// Acesso à API do app Segurança (mesmo padrão de lib/api.ts) — a API agora devolve/recebe campos em
// inglês (ver apps/api/src/safety/{db,panel}.ts), mas os nomes de função/tipo aqui continuam em
// português: são só identificadores internos deste app, não "JSON fields", e todo chamador já
// os usa. Só as propriedades dentro de cada tipo — que precisam bater byte a byte com o que a
// API realmente manda — e a montagem das URLs mudaram.

export type Sistema = "trabalho" | "publico";
export type Gravidade = "red" | "yellow";

// A API usa "work"/"public" (coluna safety.incidents.system); esta é a ÚNICA conversão entre os
// dois — todo o resto deste arquivo, e todo chamador, continua em "trabalho"/"publico".
function apiSistema(sistema: Sistema): "work" | "public" {
  return sistema === "trabalho" ? "work" : "public";
}

// Uma ocorrência como o servidor devolve (id UUIDv7 -- DECISIONS.md D8).
export type Ocorrencia = {
  id: string;
  sistema: Sistema;
  ano: number;
  mes: number;
  dia: number;
  gravidade: Gravidade;
  tipo: string | null;
  categoria: string | null;
  descricao: string;
  observacoes: string;
};

// Dados enviados ao criar/editar (o servidor cuida do id e do sistema).
export type OcorrenciaEntrada = {
  ano: number;
  mes: number;
  dia: number;
  gravidade: Gravidade;
  tipo?: string;
  categoria?: string;
  descricao?: string;
  observacoes?: string;
};

// Forma como a API realmente devolve/espera uma ocorrência (src/safety/db.ts's Incident).
type ApiIncident = {
  id: string;
  system: "work" | "public";
  year: number;
  month: number;
  day: number;
  severity: Gravidade;
  type: string | null;
  category: string | null;
  description: string;
  notes: string;
};

function fromApiIncident(o: ApiIncident): Ocorrencia {
  return {
    id: o.id,
    sistema: o.system === "work" ? "trabalho" : "publico",
    ano: o.year,
    mes: o.month,
    dia: o.day,
    gravidade: o.severity,
    tipo: o.type,
    categoria: o.category,
    descricao: o.description,
    observacoes: o.notes,
  };
}

function toApiIncidentBody(dados: OcorrenciaEntrada) {
  return {
    year: dados.ano,
    month: dados.mes,
    day: dados.dia,
    severity: dados.gravidade,
    type: dados.tipo,
    category: dados.categoria,
    description: dados.descricao,
    notes: dados.observacoes,
  };
}

const base = (sistema: Sistema) => `${API_URL}/api/safety/${apiSistema(sistema)}/incidents`;

export async function listarOcorrencias(
  sistema: Sistema,
  ano: number,
  mes: number,
): Promise<Ocorrencia[]> {
  const res = await apiFetch(`${base(sistema)}?year=${ano}&month=${mes}`);
  if (!res.ok) throw new Error(`Couldn't list incidents (${res.status})`);
  const rows = (await res.json()) as ApiIncident[];
  return rows.map(fromApiIncident);
}

export async function criarOcorrencia(
  sistema: Sistema,
  dados: OcorrenciaEntrada,
): Promise<Ocorrencia> {
  const res = await apiFetch(base(sistema), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(toApiIncidentBody(dados)),
  });
  if (!res.ok) throw new Error(`Couldn't create the incident (${res.status})`);
  return fromApiIncident(await res.json());
}

export async function atualizarOcorrencia(
  sistema: Sistema,
  id: string,
  dados: OcorrenciaEntrada,
): Promise<Ocorrencia> {
  const res = await apiFetch(`${base(sistema)}/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(toApiIncidentBody(dados)),
  });
  if (!res.ok) throw new Error(`Couldn't update the incident (${res.status})`);
  return fromApiIncident(await res.json());
}

export async function excluirOcorrencia(sistema: Sistema, id: string): Promise<void> {
  const res = await apiFetch(`${base(sistema)}/${id}`, { method: "DELETE" });
  if (!res.ok) throw new Error(`Couldn't delete the incident (${res.status})`);
}

// ===== Categorias do Público Flutuante =====

export type Categoria = { chave: string; nome: string; cor: string };
type ApiCategory = { key: string; name: string; color: string };
const fromApiCategory = (c: ApiCategory): Categoria => ({ chave: c.key, nome: c.name, cor: c.color });

export async function listarCategorias(): Promise<Categoria[]> {
  const res = await apiFetch(`${API_URL}/api/safety/public/categories`);
  if (!res.ok) throw new Error(`Couldn't list categories (${res.status})`);
  const rows = (await res.json()) as ApiCategory[];
  return rows.map(fromApiCategory);
}

export async function criarCategoria(nome: string): Promise<Categoria> {
  const res = await apiFetch(`${API_URL}/api/safety/public/categories`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: nome }),
  });
  if (!res.ok) throw new Error(`Couldn't create the category (${res.status})`);
  return fromApiCategory(await res.json());
}

// ===== KPI (horas-homem / dias perdidos) — só trabalho =====

export type Kpi = { horas_homem: number; dias_perdidos: number };

export async function obterKpi(ano: number, mes: number): Promise<Kpi> {
  const res = await apiFetch(`${API_URL}/api/safety/work/kpi?year=${ano}&month=${mes}`);
  if (!res.ok) throw new Error(`Couldn't load hours/days (${res.status})`);
  const k = (await res.json()) as { manHours: number; lostDays: number };
  return { horas_homem: k.manHours, dias_perdidos: k.lostDays };
}

export async function salvarKpi(dados: Kpi & { ano: number; mes: number }): Promise<void> {
  const res = await apiFetch(`${API_URL}/api/safety/work/kpi`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      year: dados.ano,
      month: dados.mes,
      manHours: dados.horas_homem,
      lostDays: dados.dias_perdidos,
    }),
  });
  if (!res.ok) throw new Error(`Couldn't save hours/days (${res.status})`);
}

// ===== Painel (telas de TV) =====

export type Contagem = {
  atual: number;
  recorde: number;
  ultimo: string | null;
  inicio: string;
};

export type KpiMesPainel = {
  horas_homem: number;
  dias_perdidos: number;
  acid_com: number;
  acid_sem: number;
  total: number;
  taxa_freq: number;
  taxa_freq_com: number;
  taxa_freq_sem: number;
  taxa_grav: number;
};

export type KpiAnoItem = {
  mes: number;
  com: number;
  sem: number;
  taxa_freq_com: number;
  taxa_freq_sem: number;
  taxa_grav: number;
};

export type Painel = {
  ano: number;
  mes: number;
  ocorrencias_mes: Ocorrencia[];
  contagem: Contagem;
  // só trabalho:
  kpi_mes?: KpiMesPainel;
  kpi_ano?: KpiAnoItem[];
  // só público:
  categorias?: Categoria[];
  resumo_tipo?: { acidente: number; incidente: number };
  categorias_mes?: Record<string, number>;
  categorias_ano?: Record<string, number[]>;
};

// Forma como a API realmente devolve o painel (apps/api/src/safety/panel.ts's buildPanel).
type ApiPanel = {
  year: number;
  month: number;
  incidents_month: ApiIncident[];
  streak: { current: number; record: number; last: string | null; start: string };
  kpi_month?: {
    man_hours: number;
    lost_days: number;
    accidents_with_leave: number;
    accidents_without_leave: number;
    total: number;
    freq_rate: number;
    freq_rate_with_leave: number;
    freq_rate_without_leave: number;
    severity_rate: number;
  };
  kpi_year?: {
    month: number;
    accidents_with_leave: number;
    accidents_without_leave: number;
    freq_rate_with_leave: number;
    freq_rate_without_leave: number;
    severity_rate: number;
  }[];
  categories?: ApiCategory[];
  type_summary?: { accident: number; incident: number };
  categories_month?: Record<string, number>;
  categories_year?: Record<string, number[]>;
};

export async function obterPainel(sistema: Sistema, ano: number, mes: number): Promise<Painel> {
  const res = await apiFetch(`${API_URL}/api/safety/${apiSistema(sistema)}/panel?year=${ano}&month=${mes}`);
  if (!res.ok) throw new Error(`Couldn't load the panel (${res.status})`);
  return parsePainel((await res.json()) as ApiPanel);
}

// Same panel, read by a paired TV with its display token (apps/api /api/kiosk/me/safety/...):
// scoped to the display's own org, no public endpoint involved (DECISIONS.md D9).
export async function obterPainelDisplay(token: string, sistema: Sistema, ano: number, mes: number): Promise<Painel> {
  const res = await fetch(`${API_URL}/api/kiosk/me/safety/${apiSistema(sistema)}/panel?year=${ano}&month=${mes}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Couldn't load the panel (${res.status})`);
  return parsePainel((await res.json()) as ApiPanel);
}

// A public share link's safety panel (apps/api /api/shares/:token/safety/...), DECISIONS.md D10.
export async function obterPainelShare(shareToken: string, sistema: Sistema, ano: number, mes: number): Promise<Painel> {
  const res = await fetch(`${API_URL}/api/shares/${shareToken}/safety/${apiSistema(sistema)}/panel?year=${ano}&month=${mes}`);
  if (!res.ok) throw new Error(`Couldn't load the panel (${res.status})`);
  return parsePainel((await res.json()) as ApiPanel);
}

function parsePainel(p: ApiPanel): Painel {
  return {
    ano: p.year,
    mes: p.month,
    ocorrencias_mes: p.incidents_month.map(fromApiIncident),
    contagem: { atual: p.streak.current, recorde: p.streak.record, ultimo: p.streak.last, inicio: p.streak.start },
    kpi_mes: p.kpi_month && {
      horas_homem: p.kpi_month.man_hours,
      dias_perdidos: p.kpi_month.lost_days,
      acid_com: p.kpi_month.accidents_with_leave,
      acid_sem: p.kpi_month.accidents_without_leave,
      total: p.kpi_month.total,
      taxa_freq: p.kpi_month.freq_rate,
      taxa_freq_com: p.kpi_month.freq_rate_with_leave,
      taxa_freq_sem: p.kpi_month.freq_rate_without_leave,
      taxa_grav: p.kpi_month.severity_rate,
    },
    kpi_ano: p.kpi_year?.map((k) => ({
      mes: k.month,
      com: k.accidents_with_leave,
      sem: k.accidents_without_leave,
      taxa_freq_com: k.freq_rate_with_leave,
      taxa_freq_sem: k.freq_rate_without_leave,
      taxa_grav: k.severity_rate,
    })),
    categorias: p.categories?.map(fromApiCategory),
    resumo_tipo: p.type_summary && { acidente: p.type_summary.accident, incidente: p.type_summary.incident },
    categorias_mes: p.categories_month,
    categorias_ano: p.categories_year,
  };
}

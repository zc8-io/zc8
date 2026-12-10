import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";

import { CruzGrid } from "@/features/safety/CruzGrid";
import { MESES } from "@/features/safety/cruz";
import {
  listarOcorrencias,
  criarOcorrencia,
  atualizarOcorrencia,
  excluirOcorrencia,
  obterKpi,
  salvarKpi,
  type Gravidade,
  type Kpi,
  type Ocorrencia,
} from "@/lib/safety";
import { t } from "@/i18n";

export const Route = createFileRoute("/$org/safety/work")({
  component: WorkPage,
});

const HORAS_PADRAO = 109340; // horas-homem padrão do mês, se não informado

function WorkPage() {
  const { org } = Route.useParams();
  const hoje = new Date();

  // ---- Estado principal ----
  const [ano, setAno] = useState(hoje.getFullYear());
  const [mes, setMes] = useState(hoje.getMonth() + 1);
  const [aba, setAba] = useState<"cruz" | "freq">("cruz");
  const [ocorrencias, setOcorrencias] = useState<Ocorrencia[]>([]);
  const [erro, setErro] = useState<string | null>(null);
  // Horas-homem e dias perdidos do mês (persistidos no banco via API).
  const [kpiMes, setKpiMes] = useState<Kpi>({ horas_homem: 0, dias_perdidos: 0 });
  const [kpiMsg, setKpiMsg] = useState("");

  // ---- Estado do modal ----
  const [diaAberto, setDiaAberto] = useState<number | null>(null);
  const [mostrarForm, setMostrarForm] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [formGrav, setFormGrav] = useState<Gravidade>("red");
  const [formDesc, setFormDesc] = useState("");
  const [formObs, setFormObs] = useState("");

  // Carrega as ocorrências + horas/dias do mês a partir da API.
  const carregar = useCallback(async () => {
    try {
      const [occ, kpi] = await Promise.all([
        listarOcorrencias("trabalho", ano, mes),
        obterKpi(ano, mes),
      ]);
      setOcorrencias(occ);
      setKpiMes(kpi);
      setErro(null);
    } catch (e) {
      console.error(e);
      setErro(t("safety.err.load"));
    }
  }, [ano, mes]);

  // Recarrega sempre que o ano/mês muda (e na primeira vez que a tela abre).
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch-on-mount, not a TanStack Query consumer here
    carregar();
  }, [carregar]);

  const ocorrenciasDoDia = (dia: number) => ocorrencias.filter((o) => o.dia === dia);

  // Taxas calculadas a partir da cruz (padrão de segurança do trabalho, meta 0)
  const calc = useMemo(() => {
    const com = ocorrencias.filter((o) => o.gravidade === "red").length;
    const sem = ocorrencias.filter((o) => o.gravidade === "yellow").length;
    const total = com + sem;
    const horas = kpiMes.horas_homem || HORAS_PADRAO;
    const taxa = (n: number) => (horas ? +((n * 1_000_000) / horas).toFixed(2) : 0);
    return {
      com, sem, total,
      freq: taxa(total),
      freqCom: taxa(com),
      freqSem: taxa(sem),
      grav: taxa(kpiMes.dias_perdidos), // taxa de gravidade usa os dias perdidos
    };
  }, [ocorrencias, kpiMes]);

  // ---- Ações do modal ----
  function abrirDia(dia: number) {
    setDiaAberto(dia);
    setMostrarForm(false);
    setEditId(null);
  }
  function fecharModal() {
    setDiaAberto(null);
    setMostrarForm(false);
    setEditId(null);
  }
  function novo() {
    setEditId(null);
    setFormGrav("red");
    setFormDesc("");
    setFormObs("");
    setMostrarForm(true);
  }
  function editar(o: Ocorrencia) {
    setEditId(o.id);
    setFormGrav(o.gravidade);
    setFormDesc(o.descricao);
    setFormObs(o.observacoes);
    setMostrarForm(true);
  }
  async function salvar() {
    if (diaAberto === null) return;
    const dados = {
      ano, mes, dia: diaAberto,
      gravidade: formGrav,
      descricao: formDesc,
      observacoes: formObs,
    };
    try {
      if (editId) await atualizarOcorrencia("trabalho", editId, dados);
      else await criarOcorrencia("trabalho", dados);
      await carregar(); // recarrega do banco para refletir a mudança
      setMostrarForm(false);
      setEditId(null);
    } catch (e) {
      console.error(e);
      setErro(t("safety.err.save"));
    }
  }
  async function excluir(id: string) {
    if (!confirm(t("safety.deleteConfirm"))) return;
    try {
      await excluirOcorrencia("trabalho", id);
      await carregar();
    } catch (e) {
      console.error(e);
      setErro(t("safety.err.delete"));
    }
  }
  function setKpiCampo(campo: "horas_homem" | "dias_perdidos", valor: number) {
    setKpiMes((prev) => ({ ...prev, [campo]: valor }));
  }
  async function salvarHorasDias() {
    try {
      await salvarKpi({ ano, mes, ...kpiMes });
      setKpiMsg("✓ Salvo!");
      setTimeout(() => setKpiMsg(""), 2500);
    } catch (e) {
      console.error(e);
      setErro(t("safety.err.saveKpi"));
    }
  }

  return (
    <main className="mx-auto w-full max-w-4xl p-6">
      <Link to="/$org/safety" params={{ org }} className="text-sm font-semibold text-green-700 hover:underline">
        {t("safety.backToSafety")}
      </Link>

      {/* Cabeçalho + seletores */}
      <div className="mt-3 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-green-900">🟢 {t("safety.work.title")}</h1>
          <p className="text-sm text-green-700">
            {t("safety.work.subtitle")}
          </p>
        </div>
        <div className="flex items-end gap-3">
          <div>
            <label className="mb-1 block text-sm font-semibold text-green-800">{t("safety.year")}</label>
            <input
              type="number"
              value={ano}
              onChange={(e) => setAno(+e.target.value)}
              className="w-24 rounded-md border border-green-300 p-2"
            />
          </div>
          <div>
            <label className="mb-1 block text-sm font-semibold text-green-800">{t("safety.month")}</label>
            <select
              value={mes}
              onChange={(e) => setMes(+e.target.value)}
              className="w-36 rounded-md border border-green-300 p-2"
            >
              {MESES.map((m, i) => (
                <option key={i} value={i + 1}>{m}</option>
              ))}
            </select>
          </div>
          <Link
            to="/$org/safety/report/$sistema"
            params={{ org, sistema: "trabalho" }}
            search={{ ano, mes }}
            target="_blank"
            className="rounded-md bg-emerald-700 px-3 py-2 text-sm font-semibold text-white hover:brightness-95"
          >
            {t("safety.reportBtn")}
          </Link>
          <Link
            to="/$org/safety/panel/$system"
            params={{ org, system: "work" }}
            search={{ ano, mes }}
            className="rounded-md bg-teal-600 px-3 py-2 text-sm font-semibold text-white hover:brightness-95"
          >
            {t("safety.tvBtn")}
          </Link>
        </div>
      </div>

      {/* Aviso de erro de conexão, se houver */}
      {erro && (
        <div className="mt-3 rounded-md border border-red-200 bg-red-50 p-2 text-sm text-red-700">
          {erro}
        </div>
      )}

      {/* Abas */}
      <div className="mt-4 flex flex-wrap gap-2">
        {([["cruz", `1 · ${t("safety.work.tabCross")}`], ["freq", `2 · ${t("safety.work.tabFreq")}`]] as const).map(
          ([id, texto]) => (
            <button
              key={id}
              onClick={() => setAba(id)}
              className={`rounded-t-md border-2 px-4 py-2 text-sm font-semibold transition-colors ${aba === id
                  ? "border-green-200 border-b-white bg-white text-green-900"
                  : "border-green-200 bg-green-50 text-green-700 hover:bg-green-100"
                }`}
            >
              {texto}
            </button>
          ),
        )}
      </div>

      {/* Aba: Cruz Verde */}
      {aba === "cruz" && (
        <div className="rounded-b-xl rounded-tr-xl border-2 border-green-200 bg-white p-5">
          <p className="mb-3 text-sm text-gray-500">
            {t("safety.work.crossHelp")}
          </p>

          {/* A cruz (componente compartilhado) */}
          <CruzGrid ano={ano} mes={mes} ocorrenciasMes={ocorrencias} onDiaClick={abrirDia} />

          {/* Legenda */}
          <div className="mt-4 flex flex-wrap justify-center gap-4 text-xs text-gray-600">
            <span className="flex items-center gap-1"><span className="h-3 w-3 rounded-sm bg-green-700" /> {t("safety.work.noAccident")}</span>
            <span className="flex items-center gap-1"><span className="h-3 w-3 rounded-sm bg-red-600" /> {t("safety.panel.withLeave")}</span>
            <span className="flex items-center gap-1"><span className="h-3 w-3 rounded-sm bg-yellow-400" /> {t("safety.panel.withoutLeave")}</span>
            <span className="flex items-center gap-1"><span className="h-3 w-3 rounded-sm bg-gray-200" /> {t("safety.panel.futureDay")}</span>
          </div>
        </div>
      )}

      {/* Aba: Frequência × Gravidade */}
      {aba === "freq" && (
        <div className="rounded-b-xl rounded-tr-xl border-2 border-green-200 bg-white p-6">
          <p className="mb-3 text-sm text-gray-500">
            {t("safety.work.freqHelp")}
          </p>
          <div className="flex flex-wrap gap-4">
            <div className="min-w-[150px] flex-1">
              <label className="mb-1 block text-sm font-semibold text-green-800">
                {t("safety.work.hours")}
              </label>
              <input
                type="number"
                min={0}
                value={kpiMes.horas_homem || ""}
                onChange={(e) => setKpiCampo("horas_homem", +e.target.value)}
                placeholder={`${HORAS_PADRAO}`}
                className="w-full rounded-md border border-green-300 p-2"
              />
            </div>
            <div className="min-w-[150px] flex-1">
              <label className="mb-1 block text-sm font-semibold text-green-800">
                {t("safety.work.daysLost")}
              </label>
              <input
                type="number"
                min={0}
                value={kpiMes.dias_perdidos || ""}
                onChange={(e) => setKpiCampo("dias_perdidos", +e.target.value)}
                className="w-full rounded-md border border-green-300 p-2"
              />
            </div>
          </div>

          <div className="mt-4 rounded-md border border-dashed border-green-300 bg-green-50 p-4">
            <h4 className="mb-2 text-sm font-bold text-green-900">{t("safety.work.calculated")}</h4>
            <div className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
              <div>{t("safety.work.accWith")}: <b className="text-green-900">{calc.com}</b></div>
              <div>{t("safety.work.accWithout")}: <b className="text-green-900">{calc.sem}</b></div>
              <div>{t("safety.work.accTotal")}: <b className="text-green-900">{calc.total}</b></div>
              <div>{t("safety.work.freqTotal")}: <b className="text-green-900">{calc.freq}</b></div>
              <div>{t("safety.work.freqWith")}: <b className="text-green-900">{calc.freqCom}</b></div>
              <div>{t("safety.work.freqWithout")}: <b className="text-green-900">{calc.freqSem}</b></div>
              <div>{t("safety.panel.severityRate")}: <b className="text-green-900">{calc.grav}</b></div>
            </div>
          </div>
          <div className="mt-4 flex items-center gap-3">
            <button
              onClick={salvarHorasDias}
              className="rounded-md bg-green-700 px-4 py-2 text-sm font-semibold text-white hover:brightness-95"
            >
              {t("safety.work.saveKpi")}
            </button>
            {kpiMsg && <span className="text-sm font-semibold text-green-700">{kpiMsg}</span>}
          </div>
          <p className="mt-3 text-xs text-gray-400">
            {t("safety.work.autoUpdate")}
          </p>
        </div>
      )}

      {/* Modal do dia */}
      {diaAberto !== null && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={fecharModal}
        >
          <div
            className="max-h-[92vh] w-[430px] max-w-full overflow-auto rounded-lg bg-white p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="mb-3 text-lg font-semibold text-gray-800">
              {t("safety.dayOf", { day: diaAberto, month: MESES[mes - 1]! })}
            </h3>

            {/* Lista de ocorrências do dia */}
            {!mostrarForm && (
              <>
                {ocorrenciasDoDia(diaAberto).length === 0 ? (
                  <p className="mb-2 text-sm text-gray-400">
                    {t("safety.noneThisDay")}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {ocorrenciasDoDia(diaAberto).map((o) => (
                      <div key={o.id} className="flex items-start gap-2 rounded-md border border-gray-200 p-2">
                        <span
                          className={`mt-1 h-3.5 w-3.5 flex-shrink-0 rounded-sm ${o.gravidade === "red" ? "bg-red-600" : "bg-yellow-500"}`}
                        />
                        <div className="flex-1 text-sm text-gray-700">
                          <b className="text-gray-800">
                            {o.gravidade === "red" ? t("safety.panel.withLeave") : t("safety.panel.withoutLeave")}
                          </b>
                          <br />
                          {o.descricao || <i className="text-gray-400">{t("safety.noDescription")}</i>}
                          {o.observacoes && (
                            <>
                              <br />
                              <span className="text-gray-500">Obs.: {o.observacoes}</span>
                            </>
                          )}
                        </div>
                        <div className="flex gap-1">
                          <button
                            onClick={() => editar(o)}
                            className="rounded border border-gray-300 bg-gray-50 px-2 py-1 text-xs"
                          >
                            {t("common.edit")}
                          </button>
                          <button
                            onClick={() => excluir(o.id)}
                            className="rounded border border-gray-300 bg-gray-50 px-2 py-1 text-xs text-red-700"
                          >
                            {t("common.delete")}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                <button
                  onClick={novo}
                  className="mt-3 w-full rounded-md border-2 border-dashed border-gray-400 bg-gray-50 py-2 font-semibold text-gray-600 hover:bg-gray-100"
                >
                  {t("safety.addNew")}
                </button>
              </>
            )}

            {/* Formulário de adicionar/editar */}
            {mostrarForm && (
              <div>
                <label className="mb-1 mt-2 block text-sm font-semibold text-gray-600">{t("safety.severity")}</label>
                <div className="mb-3 flex gap-2">
                  <button
                    onClick={() => setFormGrav("red")}
                    className={`flex-1 rounded-md border-2 py-2 text-sm font-semibold ${formGrav === "red" ? "border-red-600 bg-red-50 text-red-800" : "border-gray-300 bg-gray-50 text-gray-600"}`}
                  >
                    {t("safety.panel.withLeave")}
                  </button>
                  <button
                    onClick={() => setFormGrav("yellow")}
                    className={`flex-1 rounded-md border-2 py-2 text-sm font-semibold ${formGrav === "yellow" ? "border-yellow-500 bg-yellow-50 text-yellow-800" : "border-gray-300 bg-gray-50 text-gray-600"}`}
                  >
                    {t("safety.panel.withoutLeave")}
                  </button>
                </div>

                <label className="mb-1 block text-sm font-semibold text-gray-600">{t("safety.description")}</label>
                <textarea
                  value={formDesc}
                  onChange={(e) => setFormDesc(e.target.value)}
                  placeholder={t("safety.whatHappened")}
                  className="min-h-[48px] w-full rounded-md border border-gray-300 p-2 text-sm"
                />

                <label className="mb-1 mt-2 block text-sm font-semibold text-gray-600">{t("safety.notes")}</label>
                <textarea
                  value={formObs}
                  onChange={(e) => setFormObs(e.target.value)}
                  placeholder={t("safety.optional")}
                  className="min-h-[48px] w-full rounded-md border border-gray-300 p-2 text-sm"
                />

                <div className="mt-3 flex gap-2">
                  <button
                    onClick={salvar}
                    className="rounded-md bg-green-700 px-4 py-2 text-sm font-semibold text-white hover:brightness-95"
                  >
                    {t("common.save")}
                  </button>
                  <button
                    onClick={() => { setMostrarForm(false); setEditId(null); }}
                    className="rounded-md bg-gray-400 px-4 py-2 text-sm font-semibold text-white"
                  >
                    {t("common.cancel")}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </main>
  );
}

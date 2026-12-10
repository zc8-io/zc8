import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";

import { CruzGrid } from "@/features/safety/CruzGrid";
import { MESES } from "@/features/safety/cruz";
import {
  listarOcorrencias,
  criarOcorrencia,
  atualizarOcorrencia,
  excluirOcorrencia,
  listarCategorias,
  criarCategoria,
  type Categoria,
  type Gravidade,
  type Ocorrencia,
} from "@/lib/safety";
import { t } from "@/i18n";

export const Route = createFileRoute("/$org/safety/visitors")({
  component: PublicPage,
});

// ===== Tipos locais =====
type TipoEvento = "acidente" | "incidente";

function PublicPage() {
  const { org } = Route.useParams();
  const hoje = new Date();

  // ---- Estado principal ----
  const [ano, setAno] = useState(hoje.getFullYear());
  const [mes, setMes] = useState(hoje.getMonth() + 1);
  const [ocorrencias, setOcorrencias] = useState<Ocorrencia[]>([]);
  const [categorias, setCategorias] = useState<Categoria[]>([]);
  const [erro, setErro] = useState<string | null>(null);

  // ---- Estado do modal ----
  const [diaAberto, setDiaAberto] = useState<number | null>(null);
  const [mostrarForm, setMostrarForm] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [formTipo, setFormTipo] = useState<TipoEvento>("incidente");
  const [formGrav, setFormGrav] = useState<Gravidade>("red");
  const [formCat, setFormCat] = useState<string>("");
  const [formDesc, setFormDesc] = useState("");
  const [formObs, setFormObs] = useState("");

  // Carrega as ocorrências do mês + as categorias a partir da API.
  const carregar = useCallback(async () => {
    try {
      const [occ, cats] = await Promise.all([
        listarOcorrencias("publico", ano, mes),
        listarCategorias(),
      ]);
      setOcorrencias(occ);
      setCategorias(cats);
      setErro(null);
    } catch (e) {
      console.error(e);
      setErro(t("safety.err.load"));
    }
  }, [ano, mes]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch-on-mount, not a TanStack Query consumer here
    carregar();
  }, [carregar]);

  const ocorrenciasDoDia = (dia: number) => ocorrencias.filter((o) => o.dia === dia);
  const nomeCategoria = (chave: string | null) =>
    categorias.find((c) => c.chave === chave)?.nome ?? chave ?? "—";

  // Resumo do mês (acidentes × incidentes)
  const resumo = useMemo(() => {
    const acid = ocorrencias.filter((o) => o.tipo === "acidente").length;
    const inc = ocorrencias.filter((o) => o.tipo === "incidente").length;
    return { acid, inc };
  }, [ocorrencias]);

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
    setFormTipo("incidente");
    setFormGrav("red");
    setFormCat(categorias[0]?.chave ?? "");
    setFormDesc("");
    setFormObs("");
    setMostrarForm(true);
  }
  function editar(o: Ocorrencia) {
    setEditId(o.id);
    setFormTipo(o.tipo === "acidente" ? "acidente" : "incidente");
    setFormGrav(o.gravidade);
    setFormCat(o.categoria ?? categorias[0]?.chave ?? "");
    setFormDesc(o.descricao);
    setFormObs(o.observacoes);
    setMostrarForm(true);
  }
  async function novaCategoria() {
    const nome = prompt(t("safety.visitors.newCategoryPrompt"));
    if (!nome || !nome.trim()) return;
    try {
      // O servidor cria (ou devolve a existente) e ela fica salva no banco.
      const nova = await criarCategoria(nome.trim());
      setCategorias((prev) =>
        prev.some((c) => c.chave === nova.chave) ? prev : [...prev, nova],
      );
      setFormCat(nova.chave);
    } catch (e) {
      console.error(e);
      setErro(t("safety.err.category"));
    }
  }
  async function salvar() {
    if (diaAberto === null) return;
    const dados = {
      ano, mes, dia: diaAberto,
      gravidade: formGrav,
      tipo: formTipo,
      categoria: formCat,
      descricao: formDesc,
      observacoes: formObs,
    };
    try {
      if (editId) await atualizarOcorrencia("publico", editId, dados);
      else await criarOcorrencia("publico", dados);
      await carregar();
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
      await excluirOcorrencia("publico", id);
      await carregar();
    } catch (e) {
      console.error(e);
      setErro(t("safety.err.delete"));
    }
  }

  return (
    <main className="mx-auto w-full max-w-4xl p-6">
      <Link to="/$org/safety" params={{ org }} className="text-sm font-semibold text-blue-700 hover:underline">
        {t("safety.backToSafety")}
      </Link>

      {/* Cabeçalho + seletores */}
      <div className="mt-3 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-blue-900">🔵 {t("safety.visitors.title")}</h1>
          <p className="text-sm text-blue-700">
            {t("safety.visitors.subtitle")}
          </p>
        </div>
        <div className="flex items-end gap-3">
          <div>
            <label className="mb-1 block text-sm font-semibold text-blue-800">{t("safety.year")}</label>
            <input
              type="number"
              value={ano}
              onChange={(e) => setAno(+e.target.value)}
              className="w-24 rounded-md border border-blue-300 p-2"
            />
          </div>
          <div>
            <label className="mb-1 block text-sm font-semibold text-blue-800">{t("safety.month")}</label>
            <select
              value={mes}
              onChange={(e) => setMes(+e.target.value)}
              className="w-36 rounded-md border border-blue-300 p-2"
            >
              {MESES.map((m, i) => (
                <option key={i} value={i + 1}>{m}</option>
              ))}
            </select>
          </div>
          <Link
            to="/$org/safety/report/$sistema"
            params={{ org, sistema: "publico" }}
            search={{ ano, mes }}
            target="_blank"
            className="rounded-md bg-emerald-700 px-3 py-2 text-sm font-semibold text-white hover:brightness-95"
          >
            {t("safety.reportBtn")}
          </Link>
          <Link
            to="/$org/safety/panel/$system"
            params={{ org, system: "public" }}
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

      {/* Card da cruz */}
      <div className="mt-4 rounded-xl border-2 border-blue-200 bg-white p-5">
        <p className="mb-1 text-sm font-semibold text-blue-800">
          {t("safety.visitors.crossTitle")}
        </p>
        <p className="mb-3 text-sm text-gray-500">
          {t("safety.visitors.help")}
        </p>

        {/* A cruz (componente compartilhado) */}
        <CruzGrid ano={ano} mes={mes} ocorrenciasMes={ocorrencias} onDiaClick={abrirDia} />

        {/* Legenda + resumo */}
        <div className="mt-4 flex flex-wrap justify-center gap-4 text-xs text-gray-600">
          <span className="flex items-center gap-1"><span className="h-3 w-3 rounded-sm bg-green-700" /> {t("safety.panel.noOccurrence")}</span>
          <span className="flex items-center gap-1"><span className="h-3 w-3 rounded-sm bg-red-600" /> {t("safety.serious")}</span>
          <span className="flex items-center gap-1"><span className="h-3 w-3 rounded-sm bg-yellow-400" /> {t("safety.minor")}</span>
          <span className="flex items-center gap-1"><span className="h-3 w-3 rounded-sm bg-gray-200" /> {t("safety.panel.futureDay")}</span>
        </div>
        <p className="mt-2 text-center text-sm text-blue-800">
          {t("safety.visitors.monthSummary", { acc: resumo.acid, inc: resumo.inc })}
        </p>
      </div>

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
                            {o.tipo === "acidente" ? t("safety.accident") : t("safety.incident")} ·{" "}
                            {o.gravidade === "red" ? t("safety.serious") : t("safety.minor")} · {nomeCategoria(o.categoria)}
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
                {/* 1) Tipo: acidente ou incidente */}
                <label className="mb-1 mt-2 block text-sm font-semibold text-gray-600">
                  {t("safety.visitors.accOrInc")}
                </label>
                <div className="mb-3 flex gap-2">
                  {(["acidente", "incidente"] as const).map((tipo) => (
                    <button
                      key={tipo}
                      onClick={() => setFormTipo(tipo)}
                      className={`flex-1 rounded-md border-2 py-2 text-sm font-semibold ${formTipo === tipo ? "border-blue-600 bg-blue-50 text-blue-800" : "border-gray-300 bg-gray-50 text-gray-600"}`}
                    >
                      {tipo === "acidente" ? t("safety.accident") : t("safety.incident")}
                    </button>
                  ))}
                </div>

                {/* 2) Gravidade: Grave / Leve */}
                <label className="mb-1 block text-sm font-semibold text-gray-600">{t("safety.severity")}</label>
                <div className="mb-3 flex gap-2">
                  <button
                    onClick={() => setFormGrav("red")}
                    className={`flex-1 rounded-md border-2 py-2 text-sm font-semibold ${formGrav === "red" ? "border-red-600 bg-red-50 text-red-800" : "border-gray-300 bg-gray-50 text-gray-600"}`}
                  >
                    {t("safety.serious")}
                  </button>
                  <button
                    onClick={() => setFormGrav("yellow")}
                    className={`flex-1 rounded-md border-2 py-2 text-sm font-semibold ${formGrav === "yellow" ? "border-yellow-500 bg-yellow-50 text-yellow-800" : "border-gray-300 bg-gray-50 text-gray-600"}`}
                  >
                    {t("safety.minor")}
                  </button>
                </div>

                {/* 3) Categoria (com + nova) */}
                <label className="mb-1 block text-sm font-semibold text-gray-600">{t("safety.visitors.category")}</label>
                <div className="mb-1 flex items-end gap-2">
                  <select
                    value={formCat}
                    onChange={(e) => setFormCat(e.target.value)}
                    className="flex-1 rounded-md border border-gray-300 p-2 text-sm"
                  >
                    {categorias.map((c) => (
                      <option key={c.chave} value={c.chave}>{c.nome}</option>
                    ))}
                  </select>
                  <button
                    onClick={novaCategoria}
                    className="whitespace-nowrap rounded-md bg-teal-600 px-3 py-2 text-sm font-semibold text-white"
                  >
                    {t("safety.visitors.newCategory")}
                  </button>
                </div>

                <label className="mb-1 mt-2 block text-sm font-semibold text-gray-600">{t("safety.description")}</label>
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
                    className="rounded-md bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:brightness-95"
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

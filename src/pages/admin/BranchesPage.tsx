import { useState, useEffect } from "react";
import { useApi } from "../../hooks/useApi";
import { loadGoogleMaps, isGoogleMapsUsable, mapsUnavailableMessage } from "../../utils/loadGoogleMaps";
import { geocodeAddress } from "../../utils/geocodeCache";

interface Branch {
  id: number;
  slug: string;
  name: string;
  address: string;
  phone: string;
  whatsapp: string;
  email: string;
  is_open: number;
  is_active: number;
  menu_id: number | null;
  lat: number | null;
  lng: number | null;
  created_at: string;
}

interface BranchFormData {
  slug: string;
  name: string;
  address: string;
  phone: string;
  whatsapp: string;
  email: string;
  is_open: boolean;
  menu_id: number | null;
}

interface Menu {
  id: number;
  name: string;
}

export default function BranchesPage() {
  const { apiFetch } = useApi();
  const [branches, setBranches] = useState<Branch[]>([]);
  const [menus, setMenus] = useState<Menu[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showModal, setShowModal] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editingBranch, setEditingBranch] = useState<Branch | null>(null);
  const [ubicando, setUbicando] = useState(false);
  const [ubicarMsg, setUbicarMsg] = useState<string | null>(null);

  const sinUbicar = branches.filter(
    (b) => b.address && !(typeof b.lat === "number" && b.lat !== 0)
  );

  // Calcula las coordenadas de las sucursales que no las tienen y las guarda.
  // Se aprieta una vez: las sucursales no se mudan. Mientras estén guardadas,
  // el selector de sucursales ordena por cercanía SIN consultarle nada a Google,
  // que es lo que costaba USD 102 por mes.
  async function ubicarFaltantes() {
    if (!sinUbicar.length) return;
    if (!isGoogleMapsUsable()) {
      setUbicarMsg(mapsUnavailableMessage(true) || "Google Maps no está disponible.");
      return;
    }
    setUbicando(true);
    setUbicarMsg(null);
    let ok = 0;
    let fallaron: string[] = [];
    try {
      // ignorarToggle: el panel no depende del interruptor de las tiendas, así
      // esta carga se puede hacer con las tiendas todavía apagadas.
      await loadGoogleMaps([], { ignorarToggle: true });
      for (const b of sinUbicar) {
        const coords = await geocodeAddress(b.address);
        if (!coords) {
          fallaron.push(b.name);
          continue;
        }
        await apiFetch(`/api/branches/${b.id}`, {
          method: "PUT",
          body: JSON.stringify({ lat: coords.lat, lng: coords.lng }),
        });
        ok++;
      }
      const partes = [`${ok} ubicada${ok === 1 ? "" : "s"}`];
      if (fallaron.length) {
        partes.push(`${fallaron.length} sin resultado (${fallaron.join(", ")})`);
      }
      setUbicarMsg(partes.join(" · "));
      await loadBranches();
    } catch (err: any) {
      setUbicarMsg(err.message || "No se pudieron calcular las ubicaciones");
    } finally {
      setUbicando(false);
    }
  }
  /* ── Aviso global: el mismo cartel en todas las sucursales ── */
  const [aviso, setAviso] = useState({ text: "", until: "", enabled: false });
  const [avisoCargado, setAvisoCargado] = useState(false);
  const [guardandoAviso, setGuardandoAviso] = useState(false);
  const [avisoMsg, setAvisoMsg] = useState<string | null>(null);

  useEffect(() => {
    apiFetch<{ text: string; until: string; enabled: boolean }>("/api/global/notice")
      .then((d) => {
        // Si nunca se usó, dejamos cargado el texto y la fecha de las fiestas
        // para que poner el cartel sea apretar el interruptor y guardar.
        setAviso({
          text: d.text || "CERRADO POR FIESTAS.\nVOLVEMOS EL 26/12.",
          until: d.until || "",
          enabled: !!d.enabled,
        });
      })
      .catch(() => {})
      .finally(() => setAvisoCargado(true));
  }, []);

  async function guardarAviso(cambios: Partial<typeof aviso>) {
    const nuevo = { ...aviso, ...cambios };
    setGuardandoAviso(true);
    setAvisoMsg(null);
    try {
      await apiFetch("/api/global/notice", {
        method: "PUT",
        body: JSON.stringify(nuevo),
      });
      setAviso(nuevo);
      setAvisoMsg(
        nuevo.enabled && nuevo.text.trim()
          ? "Listo. El cartel ya está en las sucursales."
          : "Listo. El cartel se sacó de las sucursales."
      );
      setTimeout(() => setAvisoMsg(null), 4000);
    } catch (err: any) {
      setAvisoMsg(err.message || "No se pudo guardar");
    } finally {
      setGuardandoAviso(false);
    }
  }

  // Un vencimiento ya pasado equivale a apagado: el server deja de mandarlo.
  // Se compara contra la hora local del navegador, que es la misma que el
  // usuario escribió en el campo (toISOString daría UTC, tres horas corrido).
  const ahoraTexto = (() => {
    const d = new Date();
    const dd = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${dd(d.getMonth() + 1)}-${dd(d.getDate())}T${dd(d.getHours())}:${dd(d.getMinutes())}`;
  })();
  const avisoVencido = !!aviso.until && aviso.until <= ahoraTexto;

  /** "2026-12-26T18:00" → "26/12 a las 18:00" */
  function fechaLinda(v: string) {
    const [f, h] = (v || "").split("T");
    if (!f || !h) return v;
    const [, m, d] = f.split("-");
    return `${d}/${m} a las ${h}`;
  }
  const avisoActivo = aviso.enabled && !!aviso.text.trim() && !avisoVencido;

  const [formData, setFormData] = useState<BranchFormData>({
    slug: "",
    name: "",
    address: "",
    phone: "",
    whatsapp: "",
    email: "",
    is_open: true,
    menu_id: null,
  });

  useEffect(() => {
    loadBranches();
    loadMenus();
  }, []);

  async function loadBranches() {
    try {
      setLoading(true);
      setError(null);
      const data = await apiFetch<Branch[]>("/api/branches");
      setBranches(data);
    } catch (err: any) {
      setError(err.message || "Error al cargar sucursales");
    } finally {
      setLoading(false);
    }
  }

  async function loadMenus() {
    try {
      const data = await apiFetch<Menu[]>("/api/menus");
      setMenus(data);
    } catch {
      // ignore
    }
  }

  async function toggleOpen(id: number, currentOpen: number) {
    try {
      await apiFetch(`/api/branches/${id}`, {
        method: "PUT",
        body: JSON.stringify({ is_open: !currentOpen }),
      });
      loadBranches();
    } catch (err: any) {
      alert(err.message || "Error al cambiar estado");
    }
  }

  async function deleteBranch(id: number, name: string) {
    if (!confirm(`¿Eliminar la sucursal "${name}"? Se eliminarán todos sus datos asociados.`)) return;
    try {
      await apiFetch(`/api/branches/${id}`, { method: "DELETE" });
      loadBranches();
    } catch (err: any) {
      alert(err.message || "Error al eliminar sucursal");
    }
  }

  function openCreateModal() {
    setEditingBranch(null);
    setFormData({
      slug: "",
      name: "",
      address: "",
      phone: "",
      whatsapp: "",
      email: "",
      is_open: true,
      menu_id: null,
    });
    setShowModal(true);
  }

  function openEditModal(branch: Branch) {
    setEditingBranch(branch);
    setFormData({
      slug: branch.slug,
      name: branch.name,
      address: branch.address || "",
      phone: branch.phone || "",
      whatsapp: branch.whatsapp || "",
      email: branch.email || "",
      is_open: !!branch.is_open,
      menu_id: branch.menu_id,
    });
    setShowModal(true);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!formData.slug.trim() || !formData.name.trim()) {
      alert("Slug y nombre son requeridos");
      return;
    }

    try {
      setSaving(true);
      if (editingBranch) {
        await apiFetch(`/api/branches/${editingBranch.id}`, {
          method: "PUT",
          body: JSON.stringify(formData),
        });
      } else {
        await apiFetch("/api/branches", {
          method: "POST",
          body: JSON.stringify(formData),
        });
      }
      setShowModal(false);
      loadBranches();
    } catch (err: any) {
      alert(err.message || (editingBranch ? "Error al editar sucursal" : "Error al crear sucursal"));
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="max-w-6xl">
        <div className="text-center py-12">
          <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-emerald-500"></div>
          <p className="text-gray-400 mt-4">Cargando sucursales...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="max-w-6xl">
        <div className="bg-red-900/20 border border-red-900/50 rounded-lg p-4 text-red-400">
          {error}
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-6xl">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h2 className="text-2xl font-bold text-white mb-2">Sucursales</h2>
          <p className="text-gray-400">Gestiona las sucursales del sistema multi-tenant</p>
        </div>
        <div className="flex items-center gap-2">
        {sinUbicar.length > 0 && (
          <button
            onClick={ubicarFaltantes}
            disabled={ubicando}
            title="Calcula y guarda la ubicación de las sucursales que no la tienen. Se hace una sola vez: después el selector ordena por cercanía sin consultarle nada a Google."
            className="px-4 py-2 bg-gray-800 hover:bg-gray-700 disabled:opacity-50 text-white rounded-lg font-medium transition-colors text-sm"
          >
            {ubicando
              ? "Ubicando…"
              : `Calcular ${sinUbicar.length} ubicación${sinUbicar.length === 1 ? "" : "es"} faltante${sinUbicar.length === 1 ? "" : "s"}`}
          </button>
        )}
        <button
          onClick={openCreateModal}
          className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg font-medium transition-colors"
        >
          + Nueva Sucursal
        </button>
        </div>
      </div>

      {ubicarMsg && (
        <div className="mb-4 bg-gray-900 border border-gray-800 rounded-lg px-4 py-3 text-sm text-gray-300">
          {ubicarMsg}
        </div>
      )}

      {/* Aviso global — un cartel para las 47 de una sola vez */}
      {avisoCargado && (
        <div
          className={`mb-6 rounded-xl border p-5 ${
            avisoActivo ? "border-amber-500/40 bg-amber-500/5" : "border-gray-800 bg-gray-900"
          }`}
        >
          <div className="flex items-start justify-between gap-4">
            <div>
              <h3 className="text-lg font-semibold text-white">Aviso en todas las sucursales</h3>
              <p className="text-sm text-gray-400 mt-1 max-w-2xl">
                Un cartel que <strong className="text-gray-300">tapa la tienda</strong> en las{" "}
                {branches.length} sucursales a la vez. El cliente no lo puede cerrar y no llega al
                menú: mientras esté puesto, <strong className="text-gray-300">no se vende en ningún lado</strong>.
                El aviso propio de cada sucursal queda aparte y vuelve solo cuando este se apaga.
              </p>
            </div>
            <button
              onClick={() => guardarAviso({ enabled: !aviso.enabled })}
              disabled={guardandoAviso || (!aviso.enabled && !aviso.text.trim())}
              className={`shrink-0 px-4 py-2 rounded-lg font-medium text-sm transition-colors disabled:opacity-50 ${
                avisoActivo
                  ? "bg-amber-600 hover:bg-amber-700 text-white"
                  : "bg-gray-800 hover:bg-gray-700 text-gray-200"
              }`}
            >
              {guardandoAviso ? "Guardando…" : avisoActivo ? "Sacar el cartel" : "Poner el cartel"}
            </button>
          </div>

          <div className="grid md:grid-cols-2 gap-4 mt-4">
            <div>
              <label className="block text-sm text-gray-400 mb-1.5">Qué dice el cartel</label>
              <textarea
                value={aviso.text}
                onChange={(e) => setAviso({ ...aviso, text: e.target.value.slice(0, 300) })}
                rows={3}
                maxLength={300}
                placeholder="CERRADO POR FIESTAS."
                className="w-full px-3 py-2 bg-gray-950 border border-gray-700 rounded-lg text-white text-sm focus:outline-none focus:border-emerald-500"
              />
              <p className="text-xs text-gray-500 mt-1">
                {aviso.text.length}/300 · Cada renglón aparte se ve como un renglón aparte.
              </p>
            </div>

            <div>
              <label className="block text-sm text-gray-400 mb-1.5">Se saca solo el</label>
              <input
                type="datetime-local"
                value={aviso.until}
                onChange={(e) => setAviso({ ...aviso, until: e.target.value })}
                className="w-full px-3 py-2 bg-gray-950 border border-gray-700 rounded-lg text-white text-sm focus:outline-none focus:border-emerald-500"
              />
              <p className="text-xs text-gray-500 mt-1">
                Llegada esa fecha y hora, las sucursales vuelven a vender sin que toques nada.
                Dejalo vacío sólo si lo vas a sacar a mano.
              </p>
            </div>
          </div>

          <div className="flex items-center justify-between gap-4 mt-4">
            <div className="text-sm">
              {avisoActivo ? (
                <span className="text-amber-400 font-medium">
                  ● Puesto en las {branches.length} sucursales
                  {aviso.until ? ` hasta el ${fechaLinda(aviso.until)}` : " hasta que lo saques"}
                </span>
              ) : avisoVencido && aviso.enabled ? (
                <span className="text-gray-400">
                  ● Venció el {fechaLinda(aviso.until)} — las sucursales ya están vendiendo
                </span>
              ) : (
                <span className="text-gray-500">● Sin cartel. Las sucursales venden normal.</span>
              )}
            </div>
            <button
              onClick={() => guardarAviso({})}
              disabled={guardandoAviso}
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded-lg font-medium text-sm transition-colors"
            >
              {guardandoAviso ? "Guardando…" : "Guardar cambios"}
            </button>
          </div>

          {avisoMsg && <p className="text-sm text-gray-300 mt-3">{avisoMsg}</p>}
        </div>
      )}

      {branches.length === 0 ? (
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-8 text-center">
          <p className="text-gray-500">No hay sucursales registradas</p>
        </div>
      ) : (
        <div className="bg-gray-900 border border-gray-800 rounded-lg overflow-hidden">
          <table className="w-full">
            <thead className="bg-gray-800 border-b border-gray-700">
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-gray-400 uppercase">ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-gray-400 uppercase">Slug</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-gray-400 uppercase">Nombre</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-gray-400 uppercase">Dirección</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-gray-400 uppercase">Teléfono</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-gray-400 uppercase">Menú</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-gray-400 uppercase">Abierta</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-gray-400 uppercase">Acciones</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-800">
              {branches.map((branch) => (
                <tr key={branch.id} className="hover:bg-gray-800/50 transition-colors">
                  <td className="px-4 py-3 text-sm text-gray-300">{branch.id}</td>
                  <td className="px-4 py-3 text-sm text-gray-300 font-mono">{branch.slug}</td>
                  <td className="px-4 py-3 text-sm text-white font-medium">{branch.name}</td>
                  <td className="px-4 py-3 text-sm text-gray-400">{branch.address || "-"}</td>
                  <td className="px-4 py-3 text-sm text-gray-400">{branch.phone || "-"}</td>
                  <td className="px-4 py-3 text-sm text-gray-400">
                    {menus.find((m) => m.id === branch.menu_id)?.name || "-"}
                  </td>
                  <td className="px-4 py-3">
                    <button
                      onClick={() => toggleOpen(branch.id, branch.is_open)}
                      className={`inline-flex items-center px-2 py-1 rounded text-xs font-medium transition-colors cursor-pointer ${
                        branch.is_open
                          ? "bg-green-900/30 text-green-400 hover:bg-green-900/50"
                          : "bg-red-900/30 text-red-400 hover:bg-red-900/50"
                      }`}
                    >
                      {branch.is_open ? "Abierta" : "Cerrada"}
                    </button>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-3">
                      <button
                        onClick={() => openEditModal(branch)}
                        className="text-sm text-emerald-400 hover:text-emerald-300 font-medium"
                      >
                        Editar
                      </button>
                      <button
                        onClick={() => deleteBranch(branch.id, branch.name)}
                        className="text-sm text-red-400 hover:text-red-300 font-medium"
                      >
                        Eliminar
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Create Branch Modal */}
      {showModal && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-gray-900 rounded-lg border border-gray-800 w-full max-w-2xl max-h-[90vh] overflow-y-auto">
            <div className="sticky top-0 bg-gray-900 border-b border-gray-800 px-6 py-4 flex items-center justify-between">
              <h3 className="text-xl font-bold text-white">{editingBranch ? "Editar Sucursal" : "Nueva Sucursal"}</h3>
              <button
                onClick={() => setShowModal(false)}
                className="text-gray-400 hover:text-white"
              >
                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            <form onSubmit={handleSubmit} className="p-6 space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-gray-300 mb-1">
                    Slug <span className="text-red-400">*</span>
                  </label>
                  <input
                    type="text"
                    value={formData.slug}
                    onChange={(e) => setFormData({ ...formData, slug: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "") })}
                    className={`w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-white focus:outline-none focus:border-emerald-500 ${editingBranch ? "opacity-50 cursor-not-allowed" : ""}`}
                    placeholder="sucursal-centro"
                    required
                    disabled={!!editingBranch}
                  />
                  <p className="text-xs text-gray-500 mt-1">URL-friendly (solo minúsculas, números y guiones)</p>
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-300 mb-1">
                    Nombre <span className="text-red-400">*</span>
                  </label>
                  <input
                    type="text"
                    value={formData.name}
                    onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                    className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
                    placeholder="Sucursal Centro"
                    required
                  />
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-300 mb-1">
                  Dirección
                </label>
                <input
                  type="text"
                  value={formData.address}
                  onChange={(e) => setFormData({ ...formData, address: e.target.value })}
                  className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
                  placeholder="Av. Principal 123"
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-gray-300 mb-1">
                    Teléfono
                  </label>
                  <input
                    type="tel"
                    value={formData.phone}
                    onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                    className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
                    placeholder="11 1234-5678"
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-300 mb-1">
                    WhatsApp
                  </label>
                  <input
                    type="tel"
                    value={formData.whatsapp}
                    onChange={(e) => setFormData({ ...formData, whatsapp: e.target.value })}
                    className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
                    placeholder="5491123456789"
                  />
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-300 mb-1">
                  Email
                </label>
                <input
                  type="email"
                  value={formData.email}
                  onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                  className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
                  placeholder="sucursal@ejemplo.com"
                />
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-300 mb-1">Menú</label>
                <select
                  value={formData.menu_id ?? ""}
                  onChange={(e) => setFormData({ ...formData, menu_id: e.target.value ? Number(e.target.value) : null })}
                  className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-white focus:outline-none focus:border-emerald-500"
                >
                  <option value="">Sin menú</option>
                  {menus.map((m) => (
                    <option key={m.id} value={m.id}>{m.name}</option>
                  ))}
                </select>
                <p className="text-xs text-gray-500 mt-1">Define la lista de precios de esta sucursal</p>
              </div>

              <div>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={formData.is_open}
                    onChange={(e) => setFormData({ ...formData, is_open: e.target.checked })}
                    className="w-4 h-4 bg-gray-800 border-gray-700 rounded text-emerald-600 focus:ring-emerald-500"
                  />
                  <span className="text-sm text-gray-300">Sucursal abierta</span>
                </label>
              </div>

              <div className="flex gap-3 pt-4">
                <button
                  type="submit"
                  disabled={saving}
                  className="flex-1 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:bg-gray-700 disabled:cursor-not-allowed text-white rounded-lg font-medium transition-colors"
                >
                  {saving ? "Guardando..." : editingBranch ? "Guardar Cambios" : "Crear Sucursal"}
                </button>
                <button
                  type="button"
                  onClick={() => setShowModal(false)}
                  disabled={saving}
                  className="px-4 py-2 bg-gray-800 hover:bg-gray-700 disabled:cursor-not-allowed text-white rounded-lg font-medium transition-colors"
                >
                  Cancelar
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

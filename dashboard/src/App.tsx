import { useState, useEffect } from 'react';
import './App.css';
import { jsPDF } from 'jspdf';
import 'jspdf-autotable';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend,
  ResponsiveContainer, Cell,
} from 'recharts';

const NIVEL_CRITICO = 20;

// Formato de presentación. No altera ningún cálculo: solo redondea al mostrar.
const fmtMoney = (n: number) => '$' + Math.round(n).toLocaleString('en-US');
const fmtNum = (n: number) => n.toLocaleString('en-US');
/** Días de cobertura para lectura humana. Infinity = no se vende nada. */
const fmtDias = (d: number | null) =>
  d === null ? 's/d' : d === Infinity ? 'sin salida' : `${Math.round(d).toLocaleString('en-US')} d`;

// Cuántos SKUs muestra el gráfico en los modos detallados.
const TOP_N = 10;

/**
 * Una barra del gráfico, en cualquiera de los tres modos. Normalizar los
 * datasets a una misma forma evita duplicar el <BarChart>:
 *  · "general"  → una barra por sucursal; la magnitud son unidades.
 *  · "sucursal" → una barra por SKU dentro de la sucursal elegida; unidades.
 *  · "alertas"  → una barra por SKU en alerta; la magnitud es riesgo en $.
 */
type Barra = {
  key: string;
  corto: string;
  etiqueta: string;
  valor: number;
  esDinero: boolean;
  etiquetaValor: string;
  critica: boolean;
  detalle: { label: string; valor: string; danger?: boolean }[];
};

// ── Rotación por SKU y sucursal ───────────────────────────────────────────────
//
// 'SIN_DATOS' no es un detalle: es la diferencia entre "este producto está
// parado" y "no sabemos si está parado". Sin ventas por sucursal, marcar 'NULA'
// convertiría a los 15.000 productos en candidatos a remate, que es falso —hay
// 3.800 ventas en la base— y saldría impreso en un PDF delante de un cliente.
type RotacionSucursal = 'ALTA' | 'MEDIA' | 'BAJA' | 'NULA' | 'SIN_DATOS';

/**
 * Punto de enganche para las ventas de un producto en una sucursal.
 *
 * HOY DEVUELVE null: /api/buscar no incluye ventas, y /api/ventas solo expone
 * las 20 últimas con el NOMBRE de la sucursal y sin productoId, así que no se
 * puede agregar por (producto, sucursal). En cuanto el backend emita ventas
 * agrupadas —p.ventasPorSucursal: [{ sucursalId, cantidad }]— toda la cadena de
 * rotación se enciende sola, sin tocar nada más de este archivo.
 */
const ventasEnSucursal = (p: any, sucursalId: number): number | null => {
  const fuente = p.ventasPorSucursal ?? p.ventas;
  if (!Array.isArray(fuente)) return null;
  const hit = fuente.find((v: any) => v.sucursalId === sucursalId);
  return hit ? Number(hit.cantidad ?? hit.ventasUltimos30Dias ?? 0) : 0;
};

// Ventana de ventas que emite el backend en `ventasPorSucursal` (días).
// Debe coincidir con VENTANA_ROTACION_DIAS de src/services/inventory.service.ts.
const VENTANA_ROTACION_DIAS = 30;

/**
 * Días que duraría el stock de una sucursal al ritmo de venta de la ventana.
 * Infinity cuando hay stock y cero ventas: el stock no se agota nunca a ese ritmo.
 */
const diasDeCobertura = (stock: number, ventasPeriodo: number): number =>
  ventasPeriodo <= 0 ? Infinity : stock / (ventasPeriodo / VENTANA_ROTACION_DIAS);

/**
 * Rotación medida en DÍAS DE COBERTURA, no en ratio ventas/stock.
 *
 * El ratio anterior daba ~0,006 en todo el catálogo —hay 184 M de unidades en
 * stock contra 17.670 vendidas en 30 días—, así que nada alcanzaba ALTA ni MEDIA
 * y el 100 % caía en "candidato a remate". Los días de cobertura son además la
 * magnitud que el cliente entiende: "me queda mes y medio de este producto".
 */
const calcularRotacionSucursal = (
  stock: number,
  ventasPeriodo: number | null,
): RotacionSucursal => {
  if (ventasPeriodo === null) return 'SIN_DATOS';
  if (stock <= 0) return 'NULA';
  if (ventasPeriodo === 0) return 'NULA';

  const dias = diasDeCobertura(stock, ventasPeriodo);
  if (dias <= 30) return 'ALTA';
  if (dias <= 90) return 'MEDIA';
  if (dias <= 180) return 'BAJA';
  return 'NULA';
};

const resumenRotacionPorProducto = (p: any) => {
  const porSucursal = (p.stocks ?? []).map((st: any) => {
    const ventasPeriodo = ventasEnSucursal(p, st.sucursalId);
    return {
      sucursalId: st.sucursalId,
      stock: st.cantidad,
      ventasPeriodo,
      diasCobertura:
        ventasPeriodo === null ? null : diasDeCobertura(st.cantidad, ventasPeriodo),
      rotacion: calcularRotacionSucursal(st.cantidad, ventasPeriodo),
    };
  });

  const conDatos = porSucursal.some((s: any) => s.rotacion !== 'SIN_DATOS');
  const tieneSucursalQueRota = porSucursal.some(
    (s: any) => s.rotacion === 'ALTA' || s.rotacion === 'MEDIA',
  );
  const tieneSucursalQueNoRotaConStock = porSucursal.some(
    (s: any) => s.rotacion === 'NULA' && s.stock > 0,
  );

  const desbalanceRotacion =
    conDatos && tieneSucursalQueRota && tieneSucursalQueNoRotaConStock;

  return {
    porSucursal,
    conDatos,
    desbalanceRotacion,
    candidatoTraslado: desbalanceRotacion,
    candidatoRemate: conDatos && !tieneSucursalQueRota && tieneSucursalQueNoRotaConStock,
  };
};

const TooltipGrafico = ({ active, payload }: any) => {
  if (!active || !payload?.length) return null;
  const d: Barra = payload[0].payload;
  return (
    <div className="chart-tip">
      <div className="chart-tip-title">{d.etiqueta}</div>
      <div className="chart-tip-row">
        <span>{d.etiquetaValor}</span>
        <strong className={d.esDinero && d.valor > 0 ? 'is-danger' : ''}>
          {d.esDinero ? fmtMoney(d.valor) : `${fmtNum(d.valor)} u.`}
        </strong>
      </div>
      {d.detalle.map((r) => (
        <div className="chart-tip-row" key={r.label}>
          <span>{r.label}</span>
          <strong className={r.danger ? 'is-danger' : ''}>{r.valor}</strong>
        </div>
      ))}
      {d.critica && <div className="chart-tip-flag">Bajo el umbral crítico</div>}
    </div>
  );
};

function App() {
  const [token, setToken] = useState<string | null>(() => localStorage.getItem('token'));
  const [email, setEmail] = useState('admin@inventario.com');
  const [password, setPassword] = useState('');
  const [loginError, setLoginError] = useState('');
  const [productos, setProductos] = useState<any[]>([]);
  const [busqueda, setBusqueda] = useState('');
  const [sedeFiltrada, setSedeFiltrada] = useState<number | 'todas'>('todas');
  const [predicciones, setPredicciones] = useState<any>({});
  const [mostrarSoloAlertas, setMostrarSoloAlertas] = useState(false);
  const [panelAbierto, setPanelAbierto] = useState<'diagnostico' | 'logistica' | null>(null);

  const sedesReales = Array.from({ length: 15 }, (_, i) => ({
    id: i + 1,
    nombre: `Sucursal ${i + 1}`,
  }));

  const URL_BASE = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3002";

  const cargarDatos = async (termino: string = '') => {
    if (!token) return;
    try {
      const respuesta = await fetch(`${URL_BASE}/api/buscar?buscar=${termino}`, {
        headers: {
          "ngrok-skip-browser-warning": "true",
          Authorization: `Bearer ${token}`,
        },
      });
      if (respuesta.status === 401) {
        localStorage.removeItem('token');
        setToken(null);
        return;
      }
      const json = await respuesta.json();
      setProductos(Array.isArray(json.data) ? json.data : []);
    } catch (error) { console.warn("Sincronizando..."); }
  };

  useEffect(() => {
    cargarDatos(busqueda);
    const interval = setInterval(() => cargarDatos(busqueda), 5000);
    return () => clearInterval(interval);
  }, [busqueda, token]);

  const analisis = productos.reduce((acc, p) => {
    let riesgoSKU = 0;
    p.stocks?.forEach((st: any) => {
      if (sedeFiltrada === 'todas' || st.sucursalId === sedeFiltrada) {
        acc.inv += (p.costo * st.cantidad);
        acc.util += ((p.precio - p.costo) * st.cantidad);
        if (st.cantidad < NIVEL_CRITICO) {
          riesgoSKU += (NIVEL_CRITICO - st.cantidad) * (p.precio - p.costo);
        }
      }
      acc.porSede[st.sucursalId] = (acc.porSede[st.sucursalId] || 0) + st.cantidad;
    });
    acc.listaConRiesgo.push({ ...p, riesgoFinanciero: riesgoSKU });
    return acc;
  }, { inv: 0, util: 0, porSede: {} as Record<number, number>, listaConRiesgo: [] as any[] });

  const sedeEstrella = sedesReales.reduce(
    (mejor, s) =>
      (analisis.porSede[s.id] || 0) > (analisis.porSede[mejor.id] || 0) ? s : mejor,
    sedesReales[0],
  );

  useEffect(() => {
    const nuevasPredicciones: any = {};
    analisis.listaConRiesgo.forEach((p: any) => {
      p.stocks?.forEach((st: any) => {
        if (st.cantidad < NIVEL_CRITICO) {
          nuevasPredicciones[`${p.id}-${st.sucursalId}`] = Math.max(1, Math.round(st.cantidad / 2.2));
        }
      });
    });
    setPredicciones(nuevasPredicciones);
  }, [productos]);

  const exportarPDF = () => {
    const doc = new jsPDF();
    const criticos = analisis.listaConRiesgo.filter((p: any) => p.riesgoFinanciero > 0);
    doc.text('Plan de traslados', 14, 20);
    const body = criticos.map((p: any) => [p.sku, p.nombre, sedeEstrella.nombre, `$${p.riesgoFinanciero.toLocaleString()}`]);
    (doc as any).autoTable({ startY: 30, head: [['SKU', 'Producto', 'Origen sugerido', 'Riesgo']], body });
    doc.save('Plan_Traslados.pdf');
  };

  const sedesVisibles = sedesReales.filter(s => sedeFiltrada === 'todas' || s.id === sedeFiltrada);

  const enAlerta = (p: any) =>
    (p.stocks ?? []).some((st: any) => st.cantidad < NIVEL_CRITICO);

  const sedesEnAlerta = (p: any) =>
    (p.stocks ?? []).filter((st: any) => st.cantidad < NIVEL_CRITICO).length;

  const productosEnAlertaGlobal = analisis.listaConRiesgo.filter(enAlerta);
  const hayAlertas = productosEnAlertaGlobal.length > 0;

  const productosVisibles = !mostrarSoloAlertas
    ? analisis.listaConRiesgo
    : sedeFiltrada === 'todas'
      ? productosEnAlertaGlobal
      : productosEnAlertaGlobal.filter((p: any) =>
          (p.stocks ?? []).some(
            (st: any) => st.sucursalId === sedeFiltrada && st.cantidad < NIVEL_CRITICO,
          ),
        );

  const modo: 'general' | 'sucursal' | 'alertas' =
    sedeFiltrada !== 'todas' ? 'sucursal' : mostrarSoloAlertas ? 'alertas' : 'general';
  const sedeActiva = sedesReales.find(s => s.id === sedeFiltrada);

  const skuCorto = (sku: string) => String(sku).replace(/^SKU-/, '');
  const stockTotal = (p: any) =>
    (p.stocks ?? []).reduce((n: number, st: any) => n + st.cantidad, 0);

  let datosGrafico: Barra[];
  if (modo === 'sucursal') {
    datosGrafico = productosVisibles
      .map((p: any) => ({
        p,
        stock: p.stocks?.find((st: any) => st.sucursalId === sedeFiltrada)?.cantidad ?? 0,
      }))
      .sort((a: any, b: any) => b.p.riesgoFinanciero - a.p.riesgoFinanciero || a.stock - b.stock)
      .slice(0, TOP_N)
      .map(({ p, stock }: any): Barra => ({
        key: String(p.id),
        corto: skuCorto(p.sku),
        etiqueta: `${p.sku} · ${p.nombre}`,
        valor: stock,
        esDinero: false,
        etiquetaValor: `Stock en ${sedeActiva?.nombre}`,
        critica: stock < NIVEL_CRITICO,
        detalle: [{
          label: 'Riesgo',
          valor: fmtMoney(p.riesgoFinanciero),
          danger: p.riesgoFinanciero > 0,
        }],
      }));
  } else if (modo === 'alertas') {
    datosGrafico = productosVisibles
      .slice()
      .sort((a: any, b: any) => b.riesgoFinanciero - a.riesgoFinanciero)
      .slice(0, TOP_N)
      .map((p: any): Barra => ({
        key: String(p.id),
        corto: skuCorto(p.sku),
        etiqueta: `${p.sku} · ${p.nombre}`,
        valor: p.riesgoFinanciero,
        esDinero: true,
        etiquetaValor: 'Riesgo estimado',
        critica: true,
        detalle: [
          { label: 'Sucursales en alerta', valor: `${sedesEnAlerta(p)} de ${sedesReales.length}` },
          { label: 'Stock total', valor: `${fmtNum(stockTotal(p))} u.` },
        ],
      }));
  } else {
    datosGrafico = sedesReales.map((s): Barra => ({
      key: `sede-${s.id}`,
      corto: `S${s.id}`,
      etiqueta: s.nombre,
      valor: analisis.porSede[s.id] || 0,
      esDinero: false,
      etiquetaValor: 'Stock',
      critica: false,
      detalle: [],
    }));
  }

  const colorBarra = (b: Barra, i: number) => {
    if (modo === 'alertas') return i === 0 ? '#dc2626' : '#f87171';
    if (modo === 'sucursal') return b.critica ? '#dc2626' : '#93b4f5';
    return b.etiqueta === sedeEstrella.nombre ? '#1d4ed8' : '#93b4f5';
  };

  const tituloPanel =
    modo === 'sucursal' ? `Productos críticos · ${sedeActiva?.nombre}`
    : modo === 'alertas' ? 'Productos en alerta · mayor riesgo'
    : 'Stock por sucursal';

  const notaPanel =
    modo === 'sucursal' ? `Top ${TOP_N} por riesgo · ${fmtNum(productosVisibles.length)} productos en la consulta`
    : modo === 'alertas' ? `Top ${TOP_N} productos en alerta por riesgo estimado · ${fmtNum(productosVisibles.length)} en la consulta`
    : `Unidades totales · umbral crítico ${NIVEL_CRITICO} u.`;

  const alternarAlertas = () => {
    if (!hayAlertas && !mostrarSoloAlertas) return;
    setMostrarSoloAlertas(v => !v);
  };

  const irASedeEstrella = () => {
    setSedeFiltrada(sedeEstrella.id);
    setMostrarSoloAlertas(false);
    setBusqueda('');
  };

  const limpiarFiltros = () => {
    setMostrarSoloAlertas(false);
    setSedeFiltrada('todas');
    setBusqueda('');
  };

  const hayFiltros = mostrarSoloAlertas || sedeFiltrada !== 'todas' || busqueda !== '';

  const productosConRotacion = analisis.listaConRiesgo.map((p: any) => ({
    ...p,
    rotacionDetalle: resumenRotacionPorProducto(p),
  }));
  const rotacionPorId = new Map<number, any>(
    productosConRotacion.map((p: any) => [p.id, p.rotacionDetalle]),
  );
  const hayDatosRotacion = productosConRotacion.some((p: any) => p.rotacionDetalle.conDatos);
  const productosConDesbalanceRotacion = productosConRotacion.filter(
    (p: any) => p.rotacionDetalle.desbalanceRotacion,
  );
  const productosCandidatosRemate = productosConRotacion.filter(
    (p: any) => p.rotacionDetalle.candidatoRemate,
  );
  const productosBajaRotacion = productosConRotacion.filter((p: any) =>
    p.rotacionDetalle.porSucursal.some((s: any) => s.rotacion === 'BAJA'),
  );

  const conteoCeldas = productosVisibles.reduce(
    (acc: { agotadas: number; bajas: number }, p: any) => {
      sedesVisibles.forEach((s) => {
        const c = p.stocks?.find((st: any) => st.sucursalId === s.id)?.cantidad || 0;
        if (c === 0) acc.agotadas++;
        else if (c < NIVEL_CRITICO) acc.bajas++;
      });
      return acc;
    },
    { agotadas: 0, bajas: 0 },
  );

  const topRiesgo = analisis.listaConRiesgo
    .slice()
    .sort((a: any, b: any) => b.riesgoFinanciero - a.riesgoFinanciero)
    .slice(0, 5);

  if (import.meta.env.DEV) {
    console.log(
      'KPI productos alerta:', productosEnAlertaGlobal.length,
      '· Filas visibles:', productosVisibles.length,
      '· Barras gráfica:', datosGrafico.length,
      '· modo:', modo,
      '· rotación con datos:', hayDatosRotacion,
    );
    const muestra = productosConRotacion[0];
    if (muestra) {
      muestra.rotacionDetalle.porSucursal.forEach((s: any) =>
        console.log('Rotación sucursal', {
          sku: muestra.sku,
          sucursalId: s.sucursalId,
          stock: s.stock,
          ventasPeriodo: s.ventasPeriodo,
          diasCobertura: s.diasCobertura,
          rotacion: s.rotacion,
        }),
      );
    }
  }

  const iniciarSesion = async (e: any) => {
    e.preventDefault();
    setLoginError('');
    try {
      const r = await fetch(`${URL_BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      const data = await r.json();
      if (!r.ok || !data.token) {
        setLoginError(data.error || 'Credenciales incorrectas');
        return;
      }
      localStorage.setItem('token', data.token);
      setToken(data.token);
    } catch {
      setLoginError('No se pudo conectar con el backend');
    }
  };

  if (!token) {
    return (
      <div className="app-shell" style={{ display: 'grid', placeItems: 'center', minHeight: '100vh' }}>
        <form onSubmit={iniciarSesion} style={{ display: 'grid', gap: '12px', width: '320px', padding: '24px', border: '1px solid #ddd', borderRadius: '12px' }}>
          <h1 style={{ fontSize: '20px', margin: 0 }}>Dashboard de Inventario</h1>
          <input value={email} onChange={e => setEmail(e.target.value)} placeholder="Email" style={{ padding: '10px' }} />
          <input type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder="Contraseña" style={{ padding: '10px' }} />
          {loginError && <p style={{ color: '#b00020', margin: 0 }}>{loginError}</p>}
          <button type="submit" style={{ padding: '10px' }}>Entrar</button>
        </form>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">IN</div>
          <div>
            <h1 className="brand-title">Dashboard de Inventario</h1>
            <p className="brand-subtitle">
              Control multisucursal · {fmtNum(productos.length)} productos en vista · actualización cada 5 s
            </p>
          </div>
        </div>
        <div className="topbar-actions">
          <span className={`alert-pill ${hayAlertas ? 'is-active' : ''}`}>
            <span className="alert-dot" />
            {hayAlertas
              ? `${fmtNum(productosEnAlertaGlobal.length)} productos en alerta`
              : 'Sin productos en alerta'}
          </span>
          <button
            className={`btn ${panelAbierto === 'diagnostico' ? 'is-open' : ''}`}
            aria-pressed={panelAbierto === 'diagnostico'}
            onClick={() => setPanelAbierto(v => (v === 'diagnostico' ? null : 'diagnostico'))}
          >
            Diagnóstico
          </button>
          <button
            className={`btn ${panelAbierto === 'logistica' ? 'is-open' : ''}`}
            aria-pressed={panelAbierto === 'logistica'}
            onClick={() => setPanelAbierto(v => (v === 'logistica' ? null : 'logistica'))}
          >
            Plan logístico
          </button>
          <button onClick={exportarPDF} className="btn btn-primary">Exportar PDF</button>
          <button
            className="btn"
            onClick={() => {
              localStorage.removeItem('token');
              setToken(null);
            }}
          >
            Salir
          </button>
        </div>
      </header>

      {panelAbierto === 'diagnostico' && (
        <section className="card drawer">
          <div className="drawer-head">
            <h2 className="panel-title">Diagnóstico de la consulta actual</h2>
            <button className="btn btn-sm" onClick={() => setPanelAbierto(null)}>Cerrar</button>
          </div>
          <div className="drawer-body">
            <div className="drawer-stats">
              <div className="drawer-stat">
                <span className="drawer-stat-label">Productos en alerta</span>
                <strong className={hayAlertas ? 'is-danger' : ''}>{fmtNum(productosEnAlertaGlobal.length)}</strong>
                <span className="drawer-stat-note">de {fmtNum(analisis.listaConRiesgo.length)} en la consulta</span>
              </div>
              <div className="drawer-stat">
                <span className="drawer-stat-label">Celdas agotadas</span>
                <strong className="is-danger">{fmtNum(conteoCeldas.agotadas)}</strong>
                <span className="drawer-stat-note">stock 0 en pantalla</span>
              </div>
              <div className="drawer-stat">
                <span className="drawer-stat-label">Celdas con stock bajo</span>
                <strong className="is-warning">{fmtNum(conteoCeldas.bajas)}</strong>
                <span className="drawer-stat-note">1–{NIVEL_CRITICO - 1} u. en pantalla</span>
              </div>
              <div className="drawer-stat">
                <span className="drawer-stat-label">Sucursal con mayor stock</span>
                <strong>{sedeEstrella.nombre}</strong>
                <span className="drawer-stat-note">{fmtNum(analisis.porSede[sedeEstrella.id] || 0)} unidades</span>
              </div>
            </div>

            <h3 className="drawer-subtitle">Top productos por riesgo estimado</h3>
            {topRiesgo.length === 0 ? (
              <p className="drawer-empty">Sin productos en la consulta.</p>
            ) : (
              <ul className="drawer-list">
                {topRiesgo.map((p: any) => (
                  <li key={p.id}>
                    <span className="cell-sku">{p.sku}</span>
                    <span className="drawer-list-name" title={p.nombre}>{p.nombre}</span>
                    <span className={p.riesgoFinanciero > 0 ? 'is-danger' : 'is-faint'}>
                      {fmtMoney(p.riesgoFinanciero)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      )}

      {panelAbierto === 'logistica' && (
        <section className="card drawer">
          <div className="drawer-head">
            <h2 className="panel-title">Plan logístico</h2>
            <button className="btn btn-sm" onClick={() => setPanelAbierto(null)}>Cerrar</button>
          </div>
          <div className="drawer-body">
            {!hayDatosRotacion ? (
              <div className="drawer-notice">
                <strong>Requiere ventas por sucursal para activar esta sección</strong>
                Sin ventas por (producto, sucursal) no se puede distinguir un producto
                parado de uno que simplemente no tiene señal, así que no se emite ningún
                veredicto de traslado ni de remate.
              </div>
            ) : (
              <>
                <div className="drawer-stats">
                  <div className="drawer-stat">
                    <span className="drawer-stat-label">Candidatos a traslado</span>
                    <strong>{fmtNum(productosConDesbalanceRotacion.length)}</strong>
                    <span className="drawer-stat-note">rotan en unas sedes y están parados en otras</span>
                  </div>
                  <div className="drawer-stat">
                    <span className="drawer-stat-label">Candidatos a remate</span>
                    <strong className="is-warning">{fmtNum(productosCandidatosRemate.length)}</strong>
                    <span className="drawer-stat-note">con stock y sin rotación en ninguna sede</span>
                  </div>
                  <div className="drawer-stat">
                    <span className="drawer-stat-label">Con baja rotación</span>
                    <strong>{fmtNum(productosBajaRotacion.length)}</strong>
                    <span className="drawer-stat-note">al menos una sede con rotación BAJA</span>
                  </div>
                </div>

                <h3 className="drawer-subtitle">Traslados sugeridos</h3>
                {productosConDesbalanceRotacion.length === 0 ? (
                  <p className="drawer-empty">Ningún producto presenta desbalance de rotación.</p>
                ) : (
                  <ul className="drawer-list">
                    {productosConDesbalanceRotacion.slice(0, TOP_N).map((p: any) => {
                      const origen = p.rotacionDetalle.porSucursal.filter((s: any) => s.rotacion === 'NULA' && s.stock > 0);
                      const destino = p.rotacionDetalle.porSucursal.filter((s: any) => s.rotacion === 'ALTA' || s.rotacion === 'MEDIA');
                      return (
                        <li key={p.id}>
                          <span className="cell-sku">{p.sku}</span>
                          <span className="drawer-list-name" title={p.nombre}>{p.nombre}</span>
                          <span className="drawer-list-move">
                            desde {origen.slice(0, 3).map((s: any) => `S${s.sucursalId} (${fmtDias(s.diasCobertura)})`).join(', ') || '—'}
                            {origen.length > 3 ? '…' : ''}
                            {' → '}
                            hacia {destino.slice(0, 3).map((s: any) => `S${s.sucursalId} (${fmtDias(s.diasCobertura)})`).join(', ') || '—'}
                            {destino.length > 3 ? '…' : ''}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}
          </div>
        </section>
      )}

      <section className="kpi-grid">
        <div className="card kpi">
          <span className="kpi-label">Inversión en inventario</span>
          <div className="kpi-value">{fmtMoney(analisis.inv)}</div>
          <div className="kpi-hint">Costo total del stock en vista</div>
        </div>
        <div className="card kpi">
          <span className="kpi-label">Utilidad estimada</span>
          <div className="kpi-value is-positive">{fmtMoney(analisis.util)}</div>
          <div className="kpi-hint">Margen potencial sobre el stock actual</div>
        </div>

        <button
          type="button"
          className={`card kpi kpi-action ${sedeFiltrada === sedeEstrella.id ? 'is-active' : ''}`}
          onClick={irASedeEstrella}
          title="Ver el detalle de esta sucursal"
        >
          <span className="kpi-label">Sucursal con mayor stock</span>
          <div className="kpi-value is-compact">{sedeEstrella.nombre}</div>
          <div className="kpi-hint">
            {fmtNum(analisis.porSede[sedeEstrella.id] || 0)} unidades · ver detalle →
          </div>
        </button>

        <button
          type="button"
          className={`card kpi kpi-action ${mostrarSoloAlertas ? 'is-active is-alert' : ''}`}
          onClick={alternarAlertas}
          disabled={!hayAlertas && !mostrarSoloAlertas}
          title={hayAlertas ? 'Filtrar a los productos en alerta' : 'No hay productos bajo el umbral'}
        >
          <span className="kpi-label">Productos en alerta</span>
          <div className={`kpi-value ${hayAlertas ? 'is-danger' : ''}`}>
            {fmtNum(productosEnAlertaGlobal.length)}
          </div>
          <div className="kpi-hint">
            {hayAlertas
              ? `Stock < ${NIVEL_CRITICO} u. en alguna sucursal · ${mostrarSoloAlertas ? 'quitar filtro' : 'ver solo estos'} →`
              : `Ningún producto por debajo de ${NIVEL_CRITICO} u.`}
          </div>
        </button>

        <div className={`card kpi ${!hayDatosRotacion ? 'is-muted' : ''}`}>
          <span className="kpi-label">Desbalance de rotación</span>
          <div className="kpi-value">
            {hayDatosRotacion ? fmtNum(productosConDesbalanceRotacion.length) : '—'}
          </div>
          <div className="kpi-hint">
            {hayDatosRotacion
              ? 'Días de cobertura muy distintos entre sucursales · traslado sugerido'
              : 'Requiere ventas por sucursal · sin datos disponibles'}
          </div>
        </div>

        <div className={`card kpi ${!hayDatosRotacion ? 'is-muted' : ''}`}>
          <span className="kpi-label">Candidatos a remate</span>
          <div className="kpi-value">
            {hayDatosRotacion ? fmtNum(productosCandidatosRemate.length) : '—'}
          </div>
          <div className="kpi-hint">
            {hayDatosRotacion
              ? `Cobertura > 180 días y ninguna sucursal con rotación alta o media`
              : 'Requiere ventas por sucursal · sin datos disponibles'}
          </div>
        </div>
      </section>

      <section className="card panel">
        <div className="panel-head">
          <h2 className="panel-title">{tituloPanel}</h2>
          <span className="panel-note">{notaPanel}</span>
        </div>
        <div className="panel-body">
          {datosGrafico.length === 0 ? (
            <div className="empty-state">
              <strong>Sin datos para graficar</strong>
              Ajusta la búsqueda o cambia de sucursal.
            </div>
          ) : (
            <ResponsiveContainer width="100%" height={260}>
              <BarChart data={datosGrafico} margin={{ top: 4, right: 12, left: 4, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#eef2f7" vertical={false} />
                <XAxis
                  dataKey="corto"
                  stroke="#94a3b8"
                  fontSize={modo === 'general' ? 12 : 11}
                  tickLine={false}
                  axisLine={{ stroke: '#e2e8f0' }}
                  interval={0}
                />
                <YAxis
                  stroke="#94a3b8"
                  fontSize={12}
                  tickLine={false}
                  axisLine={false}
                  width={modo === 'alertas' ? 78 : 64}
                  tickFormatter={(v: number) => (modo === 'alertas' ? fmtMoney(v) : fmtNum(v))}
                />
                <Tooltip cursor={{ fill: '#f1f5f9' }} content={<TooltipGrafico />} />
                <Legend wrapperStyle={{ fontSize: 12, color: '#64748b', paddingTop: 8 }} />
                <Bar
                  dataKey="valor"
                  name={
                    modo === 'sucursal' ? `Unidades en ${sedeActiva?.nombre}`
                    : modo === 'alertas' ? 'Riesgo estimado ($)'
                    : 'Unidades en stock'
                  }
                  radius={[4, 4, 0, 0]}
                  maxBarSize={48}
                >
                  {datosGrafico.map((d, i) => (
                    <Cell key={d.key} fill={colorBarra(d, i)} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          )}
        </div>
      </section>

      <section className="card">
        <div className="toolbar">
          <label className="search">
            <span className="search-icon">⌕</span>
            <input
              type="text"
              placeholder="Buscar por SKU o nombre de producto…"
              value={busqueda}
              onChange={(e) => setBusqueda(e.target.value)}
            />
          </label>
          <div className="stock-legend">
            <span className="legend-item">
              <span className="stock-pill is-out">0</span>
              <strong>{fmtNum(conteoCeldas.agotadas)}</strong> celdas agotadas
            </span>
            <span className="legend-item">
              <span className="stock-pill is-low">1–{NIVEL_CRITICO - 1}</span>
              <strong>{fmtNum(conteoCeldas.bajas)}</strong> celdas con stock bajo
            </span>
          </div>

          <div className="filter">
            <span className="filter-label">Sucursal</span>
            <select
              value={sedeFiltrada}
              onChange={(e) => setSedeFiltrada(e.target.value === 'todas' ? 'todas' : Number(e.target.value))}
            >
              <option value="todas">Todas las sucursales</option>
              {sedesReales.map(s => <option key={s.id} value={s.id}>{s.nombre}</option>)}
            </select>
          </div>
        </div>

        {hayFiltros && (
          <div className="filter-bar">
            <div className="chips">
              {mostrarSoloAlertas && (
                <span className="chip is-alert">
                  Solo productos en alerta (&lt; {NIVEL_CRITICO} u.)
                  <button type="button" className="chip-x" onClick={() => setMostrarSoloAlertas(false)} aria-label="Quitar filtro de alertas">×</button>
                </span>
              )}
              {sedeFiltrada !== 'todas' && (
                <span className="chip">
                  {sedeActiva?.nombre}
                  <button type="button" className="chip-x" onClick={() => setSedeFiltrada('todas')} aria-label="Quitar filtro de sucursal">×</button>
                </span>
              )}
              {busqueda !== '' && (
                <span className="chip">
                  Búsqueda: “{busqueda}”
                  <button type="button" className="chip-x" onClick={() => setBusqueda('')} aria-label="Limpiar búsqueda">×</button>
                </span>
              )}
            </div>
            <div className="filter-bar-right">
              <span className="filter-count">
                {fmtNum(productosVisibles.length)} de {fmtNum(analisis.listaConRiesgo.length)} productos
              </span>
              <button type="button" className="btn btn-sm" onClick={limpiarFiltros}>Limpiar todo</button>
            </div>
          </div>
        )}

        {productosVisibles.length === 0 ? (
          <div className="empty-state">
            <strong>{mostrarSoloAlertas ? 'Sin productos en alerta' : 'Sin resultados'}</strong>
            {mostrarSoloAlertas
              ? 'Ningún producto de esta consulta está bajo el umbral crítico.'
              : 'No hay productos que coincidan con la búsqueda actual.'}
          </div>
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th className="col-left">Riesgo</th>
                  <th className="col-left">SKU</th>
                  <th className="col-left">Producto</th>
                  {sedesVisibles.map(s => <th key={s.id}>{s.nombre.replace('Sucursal ', 'Suc. ')}</th>)}
                </tr>
              </thead>
              <tbody>
                {productosVisibles.map((p: any) => (
                  <tr key={p.id}>
                    <td className={`col-left cell-risk ${p.riesgoFinanciero > 0 ? '' : 'is-zero'}`}>
                      {fmtMoney(p.riesgoFinanciero)}
                    </td>
                    <td className="col-left cell-sku">{p.sku}</td>
                    <td className="col-left cell-name" title={p.nombre}>
                      {p.nombre}
                      {(() => {
                        const rot = rotacionPorId.get(p.id);
                        if (!rot?.conDatos) return null;
                        if (rot.desbalanceRotacion) {
                          return <span className="badge-rot is-traslado" title="Rota en unas sucursales y está parado en otras">Traslado sugerido</span>;
                        }
                        if (rot.candidatoRemate) {
                          return <span className="badge-rot is-remate" title="Con stock y sin rotación en ninguna sucursal">Lento en todas · remate</span>;
                        }
                        return null;
                      })()}
                    </td>
                    {sedesVisibles.map(s => {
                      const c = p.stocks?.find((st: any) => st.sucursalId === s.id)?.cantidad || 0;
                      const h = predicciones[`${p.id}-${s.id}`];
                      const isCrit = c < NIVEL_CRITICO;
                      if (!isCrit) return <td key={s.id}><span className="stock-value">{fmtNum(c)}</span></td>;
                      return (
                        <td key={s.id} className="cell-crit">
                          <span className={`stock-pill ${c === 0 ? 'is-out' : 'is-low'}`}>{fmtNum(c)}</span>
                          <span className={`cell-state ${c === 0 ? 'is-out' : 'is-low'}`}>
                            {c === 0 ? 'agotado' : `stock bajo${h ? ` · ≈${h} h` : ''}`}
                          </span>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <footer className="footer">
        <span>Datos sincronizados desde el servicio de inventario</span>
        <span>Umbral de stock crítico: {NIVEL_CRITICO} unidades</span>
      </footer>
    </div>
  );
}

export default App;
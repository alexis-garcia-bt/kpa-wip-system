/**
 * Lectura heurística del Excel de forecast que manda cada cliente.
 * Los formatos cambian mucho de un cliente a otro, así que no se depende de nombres de columna fijos:
 *   1. En cada hoja se busca la columna donde más celdas traen un código de proyecto (EXP00025, EXP-276, "EXP00238.1 CONTENEDOR ...").
 *   2. La fila de encabezados es la última fila con texto que está arriba del primer código EXP (no tiene que ser la fila 1).
 *   3. La cantidad es la columna numérica de esas mismas filas; se prefiere la que tenga un encabezado tipo CANTIDAD / QTY / PIEZAS
 *      y se descartan las que parecen fecha, semana, precio o número de línea.
 *   4. Fecha: si hay una columna tipo FECHA / ENTREGA / DELIVERY se lee por fila. Si los encabezados de las columnas numéricas son
 *      fechas (formato "una columna por semana"), cada celda con cantidad se vuelve un registro con esa fecha.
 *   5. Cliente: si hay columna CLIENTE / CUSTOMER se usa por fila; si no, el que capturó el administrador.
 *   6. Planta: se buscan palabras clave (PLANTA 1, P1, PLANT 3, SIDISA) en este orden: columna PLANTA / DESTINO de la fila,
 *      cualquier celda de la misma fila, la última fila sin proyecto que la mencione arriba (título o separador de sección)
 *      y el nombre de la hoja. Si no aparece, la que capturó el administrador o N/A.
 *      Si el archivo trae una hoja por planta (cada hoja con su planta en el nombre o el título), se importan todas.
 * No guarda nada: regresa los registros encontrados y las filas que no se pudieron leer, con número de fila y columna.
 */
const { leerLibroXlsx } = require('./lectorXlsx');

class ErrorForecastExcel extends Error {}

const RE_EXP = /\bEXP[\s_-]*(\d+(?:\.\d+)?)/i;
const RE_ENC_CANTIDAD = /CANT|QTY|QUANTITY|PIEZAS|PZAS|PZS|PCS|UNIDADES|VOLUMEN|DEMANDA|FORECAST|REQUERIM|PEDIDO|ORDEN|TOTAL/;
const RE_ENC_NO_CANTIDAD = /FECHA|DATE|SEMANA|WEEK|WK|PRECIO|PRICE|COSTO|COST|IMPORTE|MONTO|USD|MXN|\$|LINEA|LÍNEA|ITEM|NO\.|^#|^ID$|^NUM|RENGL|PARTIDA|SKU|PARTE|CODIGO|CÓDIGO|EXP/;
const RE_ENC_FECHA = /FECHA|ENTREGA|DELIVERY|DATE|ETA|EMBARQUE|SHIP|REQUERIDA|NEED/;
const RE_ENC_FECHA_ENTREGA = /ENTREGA|DELIVERY|ETA|EMBARQUE|SHIP|REQUERIDA|NEED|DUE/;
const RE_ENC_FECHA_OTRA = /EMISI|ELABORA|CREAC|CAPTURA|IMPRES|PEDIDO|ORDEN|\bPO\b|ACTUALIZ/;
const RE_ENC_CLIENTE = /^(CLIENTE|CUSTOMER|CLIENT)\b/;
const RE_ENC_PLANTA = /^(PLANTA|PLANT|DESTINO|SHIP\s*TO|SITE|SITIO)\b/;

const texto = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
const enc = (v) => texto(v).toUpperCase();

// "EXP00025.6 CONTENEDOR ..." -> "EXP00025.6"; "exp-276" -> "EXP276"
const extraerCodigoExp = (v) => {
    if (typeof v !== 'string') return null;
    const m = v.match(RE_EXP);
    return m ? `EXP${m[1]}` : null;
};

// Planta mencionada en un texto: "PLANTA 1", "Planta #3", "PLANT 2", "P1", "P-3" -> "P1"/"P3" (mismo formato
// que la captura manual: P1, P2, P3, P5) y "SIDISA" -> "SIDISA". Regresa null si no menciona ninguna.
const detectarPlanta = (v) => {
    if (typeof v !== 'string') return null;
    const t = v.toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (/\bSIDISA\b/.test(t)) return 'SIDISA';
    let m = t.match(/\bPLANTA?\s*(?:NO\.?|NUM(?:ERO)?\.?|#|-)?\s*(\d{1,2})\b/);
    if (m) return `P${Number(m[1])}`;
    m = t.match(/(?:^|[^A-Z0-9])P-?(\d)(?![\d.,])/);
    if (m) return `P${m[1]}`;
    return null;
};

// Número de una celda: números de Excel o texto como "1,200" / "1 200 pzas"
const aNumero = (v) => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v !== 'string') return null;
    const t = v.replace(/\b(PZAS?|PZS|PCS|PIEZAS|UNIDADES|UDS)\b\.?/gi, '').replace(/[\s,]/g, '').trim();
    if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
    return Number(t);
};

const MESES = { ENE: 1, JAN: 1, FEB: 2, MAR: 3, ABR: 4, APR: 4, MAY: 5, JUN: 6, JUL: 7, AGO: 8, AUG: 8, SEP: 9, SET: 9, OCT: 10, NOV: 11, DIC: 12, DEC: 12 };
const iso = (a, m, d) => {
    if (a < 100) a += 2000;
    const f = new Date(Date.UTC(a, m - 1, d));
    if (isNaN(f) || f.getUTCMonth() !== m - 1 || f.getUTCDate() !== d || a < 2000 || a > 2100) return null;
    return f.toISOString().slice(0, 10);
};

// Fecha de una celda. Excel guarda las fechas como número de serie (días desde 1899-12-30).
// En texto se acepta AAAA-MM-DD, DD/MM/AAAA (o MM/DD/AAAA cuando el día no cabe como mes) y 15-ENE-2027.
const aFecha = (v) => {
    if (typeof v === 'number') {
        if (v < 36526 || v > 73051) return null; // 2000-01-01 a 2099-12-31
        return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
    }
    if (typeof v !== 'string') return null;
    const t = v.trim().toUpperCase();
    let m = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?$/);
    if (m) return iso(+m[1], +m[2], +m[3]);
    m = t.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})(?:\s.*)?$/);
    if (m) {
        const a = +m[1], b = +m[2];
        return a > 12 || b <= 12 ? iso(+m[3], b, a) : iso(+m[3], a, b);
    }
    m = t.match(/^(\d{1,2})[-/ .]?([A-Z]{3})[A-Z]*\.?[-/ .]?(\d{2,4})$/);
    if (m && MESES[m[2]]) return iso(+m[3], MESES[m[2]], +m[1]);
    return null;
};

// Analiza una hoja. Regresa null si no tiene códigos EXP.
function analizarHoja(filas) {
    // 1. Columna de proyectos: la que tenga más códigos EXP
    const conteoExp = {};
    for (const f of filas) for (const [letra, v] of Object.entries(f.celdas)) if (extraerCodigoExp(v)) conteoExp[letra] = (conteoExp[letra] || 0) + 1;
    const colProyecto = Object.keys(conteoExp).sort((a, b) => conteoExp[b] - conteoExp[a] || a.length - b.length || a.localeCompare(b))[0];
    if (!colProyecto) return null;

    const filasDatos = filas.filter(f => extraerCodigoExp(f.celdas[colProyecto]));
    const primeraDatos = filasDatos[0].numero;

    // 2. Encabezados: la fila más cercana arriba del primer EXP con al menos dos celdas de texto
    let filaEnc = null;
    for (const f of filas) {
        if (f.numero >= primeraDatos) break;
        const conTexto = Object.values(f.celdas).filter(v => typeof v === 'string' && v.trim() && aNumero(v) === null).length;
        const conFecha = Object.values(f.celdas).filter(v => aFecha(v)).length;
        if (conTexto >= 2 || conTexto + conFecha >= 3) filaEnc = f;
    }
    const encabezados = filaEnc ? filaEnc.celdas : {};

    // Columnas candidatas (todas las que tienen algo en las filas con EXP, menos la del proyecto)
    const letras = new Set();
    filasDatos.forEach(f => Object.keys(f.celdas).forEach(l => { if (l !== colProyecto) letras.add(l); }));
    const ordenCol = (a, b) => a.length - b.length || a.localeCompare(b);
    const columnas = [...letras].sort(ordenCol);

    const encDe = (l) => enc(encabezados[l]);
    const colCliente = columnas.find(l => RE_ENC_CLIENTE.test(encDe(l))) || null;
    const colPlanta = columnas.find(l => RE_ENC_PLANTA.test(encDe(l))) || null;

    // Columna de fecha por fila: encabezado tipo FECHA y la mayoría de sus valores son fechas
    const fechasEn = (l) => filasDatos.filter(f => aFecha(f.celdas[l])).length;
    // Se prefiere ENTREGA / DELIVERY y se descartan fechas de emisión o de pedido
    const puntajeFecha = (l) => (RE_ENC_FECHA_ENTREGA.test(encDe(l)) ? 2 : 0) + fechasEn(l) / filasDatos.length;
    const colFecha = columnas
        .filter(l => RE_ENC_FECHA.test(encDe(l)) && !(RE_ENC_FECHA_OTRA.test(encDe(l)) && !RE_ENC_FECHA_ENTREGA.test(encDe(l))) && fechasEn(l) >= Math.max(1, filasDatos.length * 0.5))
        .sort((a, b) => puntajeFecha(b) - puntajeFecha(a) || ordenCol(a, b))[0] || null;

    const numericosEn = (l) => filasDatos.filter(f => { const n = aNumero(f.celdas[l]); return n !== null && n >= 0; }).length;

    // 4b. Formato ancho: varias columnas numéricas cuyo encabezado es una fecha (una columna por semana)
    const colsPorFecha = columnas.filter(l => l !== colFecha && aFecha(encabezados[l]) && numericosEn(l) > 0);
    if (colsPorFecha.length >= 2) {
        return {
            formato: 'columnas_por_fecha', colProyecto, colCliente, colPlanta, colFecha: null, colCantidad: null, filas,
            colsPorFecha: colsPorFecha.map(l => ({ letra: l, fecha: aFecha(encabezados[l]) })),
            filaEncabezados: filaEnc ? filaEnc.numero : null, encabezados, filasDatos, puntaje: filasDatos.length
        };
    }

    // 3. Columna de cantidad
    const candidatas = columnas.filter(l => l !== colFecha && l !== colCliente && l !== colPlanta && numericosEn(l) > 0);
    const puntaje = (l) => {
        const e = encDe(l);
        let p = numericosEn(l) / filasDatos.length; // 0 a 1
        if (RE_ENC_CANTIDAD.test(e)) p += 2;
        if (RE_ENC_NO_CANTIDAD.test(e) && !RE_ENC_CANTIDAD.test(e)) p -= 3;
        // Columnas donde todos los valores parecen números de serie de fecha (sin encabezado claro)
        if (!RE_ENC_CANTIDAD.test(e) && filasDatos.every(f => f.celdas[l] == null || (typeof f.celdas[l] === 'number' && f.celdas[l] >= 36526 && f.celdas[l] <= 73051))) p -= 1;
        // Decimales casi nunca son cantidades de piezas
        if (filasDatos.some(f => typeof f.celdas[l] === 'number' && !Number.isInteger(f.celdas[l]))) p -= 0.5;
        return p;
    };
    let colCantidad = candidatas.sort((a, b) => puntaje(b) - puntaje(a) || ordenCol(a, b))[0] || null;
    if (colCantidad && puntaje(colCantidad) <= 0) colCantidad = null;

    return {
        formato: 'simple', colProyecto, colCliente, colPlanta, colFecha, colCantidad, filas,
        filaEncabezados: filaEnc ? filaEnc.numero : null, encabezados, filasDatos, puntaje: filasDatos.length
    };
}

// Ajusta las columnas detectadas (solo formato simple):
//   opciones.columnas  = { cantidad: 'F', fecha: 'H' | '' }  elegidas a mano por el administrador ('' en fecha = usar la capturada)
//   opciones.preferidas = { cantidad: 'QTY', fecha: 'ETA' | '' } encabezados que se usaron la última vez con ese cliente (memoria)
// a.origen dice de dónde salió cada columna: 'auto' (detectada), 'memoria' (formato aprendido del cliente) o 'manual'.
function ajustarColumnas(a, opciones) {
    a.origen = { cantidad: 'auto', fecha: 'auto' };
    if (!opciones || a.formato !== 'simple') return;
    const conDatos = (l) => !!l && l !== a.colProyecto && a.filasDatos.some(f => f.celdas[l] != null && f.celdas[l] !== '');
    const porEncabezado = (e) => {
        const buscado = enc(e);
        if (!buscado) return null;
        return Object.keys(a.encabezados).find(l => l !== a.colProyecto && enc(a.encabezados[l]) === buscado) || null;
    };
    for (const campo of ['cantidad', 'fecha']) {
        const llave = campo === 'cantidad' ? 'colCantidad' : 'colFecha';
        const elegida = opciones.columnas ? opciones.columnas[campo] : undefined;
        if (elegida !== undefined && elegida !== null) {
            if (campo === 'fecha' && elegida === '') { a[llave] = null; a.origen[campo] = 'manual'; }
            else if (conDatos(String(elegida).toUpperCase())) { a[llave] = String(elegida).toUpperCase(); a.origen[campo] = 'manual'; }
            continue;
        }
        const pref = opciones.preferidas ? opciones.preferidas[campo] : undefined;
        if (pref === undefined || pref === null) continue;
        if (campo === 'fecha' && pref === '') {
            if (a[llave]) { a[llave] = null; a.origen[campo] = 'memoria'; }
            continue;
        }
        const letra = porEncabezado(pref);
        if (letra && conDatos(letra) && letra !== a[llave]) { a[llave] = letra; a.origen[campo] = 'memoria'; }
        else if (letra && letra === a[llave]) a.origen[campo] = 'memoria';
    }
}

// Columnas que el administrador puede elegir (las que traen algo en las filas con proyecto)
function candidatosDe(a) {
    const letras = new Set();
    a.filasDatos.forEach(f => Object.keys(f.celdas).forEach(l => { if (l !== a.colProyecto) letras.add(l); }));
    const nombreCol = nombreColDe(a);
    return [...letras].sort((x, y) => x.length - y.length || x.localeCompare(y))
        .map(l => ({ letra: l, nombre: nombreCol(l), encabezado: enc(a.encabezados[l]) }));
}

/**
 * @param {Buffer} buffer  archivo .xlsx
 * @param {{ cliente?: string, fecha_entrega?: string, planta?: string }} defaults  valores capturados en pantalla
 * @param {{ columnas?: object, preferidas?: object }} opciones  columnas elegidas a mano o recordadas del cliente
 * @returns {{ hoja, analisis, registros: [{fila, cliente, proyecto, cantidad, fecha_entrega, planta}], omitidas: [{fila, mensaje}], filasLeidas, planta }}
 */
function leerForecastExcel(buffer, defaults = {}, opciones = null) {
    let libro;
    try {
        libro = leerLibroXlsx(buffer);
    } catch (e) {
        throw new ErrorForecastExcel('No se pudo leer el archivo. Ábrelo en Excel, guárdalo como libro de Excel (.xlsx) e inténtalo de nuevo.');
    }
    const analizadas = [];
    for (const h of libro) {
        const a = analizarHoja(h.filas);
        if (a) analizadas.push({ hoja: h.nombre, analisis: a, plantaHoja: plantaDeHoja(h.nombre, a) });
    }
    if (!analizadas.length) {
        throw new ErrorForecastExcel(`No se encontró ningún código de proyecto que empiece con EXP en el archivo (hojas revisadas: ${libro.map(h => h.nombre).join(', ') || 'ninguna'}). Revisa que sea el forecast del cliente o avísale al administrador.`);
    }
    // Se usa la hoja con más códigos EXP (los clientes a veces mandan portada o resumen en la primera).
    // Excepción: si cada hoja con proyectos es de una planta distinta (P1, P3, SIDISA...), se leen todas.
    const mejor = analizadas.slice().sort((x, y) => y.analisis.puntaje - x.analisis.puntaje)[0];
    const plantasHojas = new Set(analizadas.map(h => h.plantaHoja));
    const porPlanta = analizadas.length > 1 && analizadas.every(h => h.plantaHoja) && plantasHojas.size === analizadas.length;
    const hojas = porPlanta ? analizadas : [mejor];
    hojas.forEach(h => ajustarColumnas(h.analisis, opciones));

    const registros = [];
    const omitidas = [];
    let filasLeidas = 0;
    for (const h of hojas) {
        const r = leerHoja(h, defaults, hojas.length > 1);
        registros.push(...r.registros);
        omitidas.push(...r.omitidas);
        filasLeidas += h.analisis.filasDatos.length;
    }
    const a = mejor.analisis;
    return {
        hoja: hojas.map(h => h.hoja).join(', '), analisis: a, nombreCol: nombreColDe(a), registros, omitidas, filasLeidas,
        candidatos: candidatosDe(a), origen: a.origen, encabezadoDe: (l) => (l ? enc(a.encabezados[l]) : ''),
        planta: descripcionPlanta(hojas) || (registros.some(r => r.planta !== 'N/A' && r.planta !== texto(defaults.planta).toUpperCase()) ? 'texto de las filas' : null)
    };
}

// "columna CANTIDAD (D)" o "columna D"
const nombreColDe = (a) => (l) => {
    const v = a.encabezados[l];
    const f = a.formato === 'columnas_por_fecha' ? aFecha(v) : null;
    const e = f ? f.split('-').reverse().join('/') : texto(v);
    return e ? `columna ${e} (${l})` : `columna ${l}`;
};

// Planta de toda la hoja: el nombre de la hoja o una fila de título arriba de los encabezados
function plantaDeHoja(nombre, a) {
    const p = detectarPlanta(nombre);
    if (p) return p;
    const limite = a.filaEncabezados || a.filasDatos[0].numero;
    for (const f of a.filas) {
        if (f.numero >= limite) break;
        for (const v of Object.values(f.celdas)) { const pv = detectarPlanta(v); if (pv) return pv; }
    }
    return null;
}

// Planta de una fila de datos: columna PLANTA / DESTINO, luego cualquier otra celda de texto de la fila
function plantaDeFila(a, f) {
    if (a.colPlanta) {
        const v = f.celdas[a.colPlanta];
        const p = detectarPlanta(v);
        if (p) return p;
        if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 20) return `P${v}`;
        const t = texto(v).toUpperCase();
        if (t && !/^(N\/?A|-+|NA)$/.test(t)) return t.slice(0, 50);
    }
    for (const [l, v] of Object.entries(f.celdas)) {
        if (l === a.colCantidad || l === a.colFecha || l === a.colCliente) continue;
        const p = detectarPlanta(v);
        if (p) return p;
    }
    return null;
}

function leerHoja(h, defaults, variasHojas) {
    const a = h.analisis;
    const nombreCol = nombreColDe(a);
    if (a.formato === 'simple' && !a.colCantidad) {
        throw new ErrorForecastExcel(`Se encontraron proyectos EXP en la ${nombreCol(a.colProyecto)} de la hoja ${h.hoja}, pero ninguna columna con cantidades numéricas a su lado. Revisa el archivo o avísale al administrador.`);
    }

    const clienteDefault = texto(defaults.cliente).toUpperCase();
    const fechaDefault = String(defaults.fecha_entrega || '').slice(0, 10);
    const plantaDefault = h.plantaHoja || texto(defaults.planta).toUpperCase().slice(0, 50) || 'N/A';
    const registros = [];
    const omitidas = [];
    const prefijo = variasHojas ? `Hoja ${h.hoja}, fila` : 'Fila';

    // Separadores de sección: una fila sin código EXP que menciona una planta aplica a las filas de abajo
    const filasProyecto = new Set(a.filasDatos.map(f => f.numero));
    const seccionDe = new Map();
    let seccion = null;
    for (const f of a.filas) {
        if (filasProyecto.has(f.numero)) { seccionDe.set(f.numero, seccion); continue; }
        if (a.filaEncabezados && f.numero <= a.filaEncabezados) continue;
        for (const v of Object.values(f.celdas)) { const p = detectarPlanta(v); if (p) { seccion = p; break; } }
    }

    for (const f of a.filasDatos) {
        const proyecto = extraerCodigoExp(f.celdas[a.colProyecto]);
        const cliente = (a.colCliente && texto(f.celdas[a.colCliente]).toUpperCase()) || clienteDefault;
        const planta = plantaDeFila(a, f) || seccionDe.get(f.numero) || plantaDefault;
        const omitir = (motivo) => omitidas.push({ fila: f.numero, proyecto, mensaje: `${prefijo} ${f.numero} (${proyecto}): ${motivo}` });
        if (!cliente) { omitir(`falta el cliente${a.colCliente ? ` en la ${nombreCol(a.colCliente)}` : ''}`); continue; }

        if (a.formato === 'columnas_por_fecha') {
            for (const c of a.colsPorFecha) {
                const v = f.celdas[c.letra];
                if (v == null || v === '') continue;
                const n = aNumero(v);
                if (n === null && !/\d/.test(texto(v))) continue; // "-", "n/a": sin pedido esa semana
                if (n === null) { omitir(`la ${nombreCol(c.letra)} dice "${texto(v).slice(0, 30)}" y debe ser un número`); continue; }
                if (n <= 0) continue; // semanas sin pedido
                registros.push({ fila: f.numero, cliente, proyecto, cantidad: Math.round(n), fecha_entrega: c.fecha, planta });
            }
            continue;
        }

        const v = f.celdas[a.colCantidad];
        const n = aNumero(v);
        if (v == null || v === '') { omitir(`falta la cantidad en la ${nombreCol(a.colCantidad)}`); continue; }
        if (n === null) { omitir(`la ${nombreCol(a.colCantidad)} dice "${texto(v).slice(0, 30)}" y debe ser un número`); continue; }
        if (n <= 0) { omitir(`la cantidad en la ${nombreCol(a.colCantidad)} está en 0 o negativa`); continue; }
        let fecha = null;
        if (a.colFecha) {
            const vf = f.celdas[a.colFecha];
            fecha = aFecha(vf);
            if (!fecha && vf != null && vf !== '' && !fechaDefault) { omitir(`la ${nombreCol(a.colFecha)} dice "${texto(vf).slice(0, 30)}" y no se reconoce como fecha`); continue; }
        }
        fecha = fecha || fechaDefault;
        if (!fecha) { omitir('no tiene fecha de entrega. Escribe una fecha antes de importar'); continue; }
        registros.push({ fila: f.numero, cliente, proyecto, cantidad: Math.round(n), fecha_entrega: fecha, planta });
    }

    return { registros, omitidas };
}

// De dónde salió la planta, para mostrarlo junto a las columnas detectadas
function descripcionPlanta(hojas) {
    if (hojas.length > 1) return `una hoja por planta (${hojas.map(h => `${h.hoja}: ${h.plantaHoja}`).join(', ')})`;
    const h = hojas[0];
    if (h.analisis.colPlanta) return nombreColDe(h.analisis)(h.analisis.colPlanta);
    if (h.plantaHoja) return `${h.plantaHoja} en el título o nombre de la hoja`;
    return null;
}

module.exports = { leerForecastExcel, ErrorForecastExcel, extraerCodigoExp, aFecha, aNumero, detectarPlanta };

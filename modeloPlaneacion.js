/**
 * Modelo de planeación que aprende del uso real (sin servicios externos).
 *
 * Para cada PROYECTO-COMPONENTE junta, semana por semana (semana ISO):
 *   - lo que pidió el forecast (cantidad del forecast × piezas por unidad de la receta del Master), y
 *   - lo que de verdad se consumió: SALIDAS del WIP con destino PRODUCCIÓN.
 * Con esa historia aprende dos cosas, que se recalculan con cada movimiento y cada forecast nuevo:
 *   1. Factor real/pronosticado: cuánto se usa de verdad por cada pieza que dice el forecast
 *      (promedio ponderado: las semanas recientes pesan más).
 *   2. Consumo semanal promedio y su variación (suavizado exponencial).
 * Con eso sugiere cuántas piezas tener para cubrir las siguientes N semanas:
 *   forecast de cada semana × factor aprendido (o el consumo promedio si esa semana no hay forecast)
 *   + un colchón de seguridad por la variación del consumo.
 * Con poca historia el factor se acerca a 1 (se confía en el forecast tal cual) y el colchón es menor;
 * entre más semanas de datos, más pesa lo aprendido.
 */

const DIA_MS = 86400000;

// Lunes (UTC) de la semana ISO de una fecha 'AAAA-MM-DD...' o Date
function lunesDe(fecha) {
    const d = fecha instanceof Date ? new Date(fecha.getTime()) : new Date(`${String(fecha).slice(0, 10)}T00:00:00Z`);
    if (isNaN(d)) return null;
    const base = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    const dia = base.getUTCDay() || 7;
    base.setUTCDate(base.getUTCDate() - (dia - 1));
    return base;
}

// Número de semana (entero consecutivo) para poder restar semanas fácilmente
const indiceSemana = (lunes) => Math.round(lunes.getTime() / (7 * DIA_MS));

// "Semana 50" (ISO) a partir del índice
function etiquetaSemana(indice) {
    const d = new Date(indice * 7 * DIA_MS + 3 * DIA_MS); // jueves de esa semana
    const inicio = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    return Math.ceil(((d - inicio) / DIA_MS + 1) / 7);
}

const PARAMETROS = {
    alfaConsumo: 0.3,        // suavizado del consumo semanal
    pesoReciente: 0.9,       // peso de cada semana hacia atrás para el factor (0.9^edad)
    semanasConfianzaFactor: 8,
    semanasConfianzaConsumo: 6,
    ventanaSemanas: 52,      // historia máxima que se usa
    factorMin: 0.25,
    factorMax: 4,
    z: 1.28                  // colchón para cubrir ~90% de las semanas
};

/**
 * @param {object} datos
 *   consumos:        [{ clave, piezas, fecha }]   SALIDAS a PRODUCCIÓN (clave = "PROYECTO-COMPONENTE")
 *   requerimientos:  [{ clave, proyecto, componente, piezas, fecha_entrega, estado }]  forecast × receta (sin CANCELADOS)
 *   stock:           { clave: piezas }  inventario WIP actual
 *   hoy:             Date
 *   semanas:         horizonte a cubrir (2 a 4)
 */
function calcularSugeridos({ consumos = [], requerimientos = [], stock = {}, hoy = new Date(), semanas = 3 }, p = PARAMETROS) {
    const H = Math.min(Math.max(parseInt(semanas, 10) || 3, 1), 8);
    const semActual = indiceSemana(lunesDe(hoy));
    const desde = semActual - p.ventanaSemanas;

    const porClave = new Map();
    const reg = (clave) => {
        if (!porClave.has(clave)) porClave.set(clave, { clave, cons: new Map(), fcPasado: new Map(), fcFuturo: new Map(), proyecto: null, componente: null, primera: Infinity });
        return porClave.get(clave);
    };
    const sumar = (mapa, k, v) => mapa.set(k, (mapa.get(k) || 0) + v);

    for (const c of consumos) {
        const l = lunesDe(c.fecha);
        const piezas = Number(c.piezas) || 0;
        if (!l || piezas <= 0 || !c.clave) continue;
        const s = indiceSemana(l);
        if (s < desde || s > semActual) continue;
        const r = reg(c.clave);
        sumar(r.cons, s, piezas);
        r.primera = Math.min(r.primera, s);
    }
    for (const q of requerimientos) {
        const l = lunesDe(q.fecha_entrega);
        const piezas = Number(q.piezas) || 0;
        if (!l || piezas <= 0 || !q.clave) continue;
        const s = indiceSemana(l);
        const r = reg(q.clave);
        r.proyecto = r.proyecto || q.proyecto || null;
        r.componente = r.componente || q.componente || null;
        if (s < semActual) {
            if (s >= desde) { sumar(r.fcPasado, s, piezas); r.primera = Math.min(r.primera, s); }
            // Forecast vencido que sigue ACTIVO: todavía se debe, cuenta para esta semana
            if (q.estado === 'ACTIVO') sumar(r.fcFuturo, semActual, piezas);
        } else {
            if (s < semActual + H) sumar(r.fcFuturo, s, piezas);
        }
    }

    const resultado = [];
    for (const r of porClave.values()) {
        // Semanas completas de historia (sin contar la actual, que va a la mitad)
        const semanasHistoria = r.primera === Infinity ? 0 : Math.max(0, semActual - r.primera);

        // Consumo semanal suavizado y su variación, incluyendo semanas en cero
        let media = null, varianza = 0, totalConsumido = 0;
        for (let s = r.primera; s < semActual; s++) {
            const x = r.cons.get(s) || 0;
            totalConsumido += x;
            if (media === null) { media = x; continue; }
            const dif = x - media;
            media += p.alfaConsumo * dif;
            varianza = (1 - p.alfaConsumo) * (varianza + p.alfaConsumo * dif * dif);
        }
        media = media || 0;
        const desviacion = Math.sqrt(varianza);

        // Factor real / pronosticado, ponderado hacia lo reciente, desde la primera semana con forecast
        let sumReal = 0, sumFc = 0, semanasConFc = 0, primeraFc = Infinity;
        for (const s of r.fcPasado.keys()) primeraFc = Math.min(primeraFc, s);
        if (primeraFc !== Infinity) {
            for (let s = primeraFc; s < semActual; s++) {
                const w = Math.pow(p.pesoReciente, semActual - 1 - s);
                sumReal += w * (r.cons.get(s) || 0);
                const fc = r.fcPasado.get(s) || 0;
                sumFc += w * fc;
                if (fc > 0) semanasConFc++;
            }
        }
        // Sin ninguna salida a PRODUCCIÓN registrada no hay nada que aprender todavía: se usa el forecast tal cual
        // (evita que un componente que se saca con otro nombre parezca que no se usa)
        const sinConsumo = totalConsumido <= 0;
        const factorCrudo = sumFc > 0 && !sinConsumo ? sumReal / sumFc : 1;
        const confFactor = sinConsumo ? 0 : Math.min(1, semanasConFc / p.semanasConfianzaFactor);
        const factor = Math.min(p.factorMax, Math.max(p.factorMin, 1 + (factorCrudo - 1) * confFactor));
        const confConsumo = Math.min(1, semanasHistoria / p.semanasConfianzaConsumo);

        // Demanda esperada de las siguientes H semanas
        const detalleSemanas = [];
        let demanda = 0, forecastHorizonte = 0;
        for (let s = semActual; s < semActual + H; s++) {
            const fc = r.fcFuturo.get(s) || 0;
            forecastHorizonte += fc;
            const esperado = fc > 0 ? fc * factor : media * confConsumo;
            demanda += esperado;
            detalleSemanas.push({ semana: etiquetaSemana(s), forecast: Math.round(fc), esperado: Math.round(esperado) });
        }
        const colchon = p.z * desviacion * Math.sqrt(H) * confConsumo;
        const sugerido = Math.ceil(demanda + colchon);
        const existencia = Math.max(0, Math.round(stock[r.clave] || 0));

        if (sugerido <= 0 && forecastHorizonte <= 0) continue; // nada que cubrir

        const diferencia = existencia - sugerido;
        let estado = 'CUBIERTO';
        if (diferencia < 0) estado = 'FALTA';
        else if (sugerido > 0 && existencia > sugerido * 1.5 && diferencia >= 50) estado = 'SOBRA';

        const confianza = sinConsumo ? 'APRENDIENDO' : (semanasHistoria >= 12 && semanasConFc >= 4 ? 'ALTA' : (semanasHistoria >= 4 ? 'MEDIA' : 'APRENDIENDO'));
        const [proyecto, ...resto] = String(r.clave).split('-');
        resultado.push({
            clave: r.clave,
            proyecto: r.proyecto || proyecto,
            componente: r.componente || resto.join('-') || null,
            forecast_horizonte: Math.round(forecastHorizonte),
            consumo_semanal: Math.round(media),
            factor: Math.round(factor * 100) / 100,
            factor_crudo: sumFc > 0 && !sinConsumo ? Math.round(factorCrudo * 100) / 100 : null,
            sin_consumo: sinConsumo,
            semanas_historia: semanasHistoria,
            semanas_con_forecast: semanasConFc,
            total_consumido: Math.round(totalConsumido),
            colchon: Math.round(colchon),
            sugerido,
            existencia,
            diferencia,
            estado,
            confianza,
            semanas: detalleSemanas
        });
    }
    const orden = { FALTA: 0, CUBIERTO: 1, SOBRA: 2 };
    resultado.sort((a, b) => orden[a.estado] - orden[b.estado] || a.diferencia - b.diferencia || a.clave.localeCompare(b.clave));
    return { semanas: H, semana_actual: etiquetaSemana(semActual), sugeridos: resultado };
}

module.exports = { calcularSugeridos, lunesDe, indiceSemana, etiquetaSemana, PARAMETROS };

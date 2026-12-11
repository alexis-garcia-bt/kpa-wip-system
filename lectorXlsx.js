/**
 * Lector mínimo de archivos .xlsx sin dependencias (solo zlib de Node).
 * Un .xlsx es un ZIP con XML adentro; aquí se lee el directorio del ZIP, se descomprimen
 * las partes necesarias y se sacan los valores de una hoja por nombre.
 * Regresa las filas como objetos { numero, celdas: { A: valor, B: valor, ... } }.
 * Para fórmulas usa el último valor calculado que Excel dejó guardado.
 */
const zlib = require('zlib');

function leerZip(buffer) {
    // Fin del directorio central: firma 0x06054b50, buscada desde el final
    let eocd = -1;
    for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
        if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('El archivo no es un Excel .xlsx válido');
    const total = buffer.readUInt16LE(eocd + 10);
    let pos = buffer.readUInt32LE(eocd + 16);
    const archivos = {};
    for (let n = 0; n < total; n++) {
        if (buffer.readUInt32LE(pos) !== 0x02014b50) throw new Error('Directorio del archivo .xlsx dañado');
        const metodo = buffer.readUInt16LE(pos + 10);
        const tamComprimido = buffer.readUInt32LE(pos + 20);
        const largoNombre = buffer.readUInt16LE(pos + 28);
        const largoExtra = buffer.readUInt16LE(pos + 30);
        const largoComentario = buffer.readUInt16LE(pos + 32);
        const offsetLocal = buffer.readUInt32LE(pos + 42);
        const nombre = buffer.toString('utf8', pos + 46, pos + 46 + largoNombre);
        archivos[nombre] = { metodo, tamComprimido, offsetLocal };
        pos += 46 + largoNombre + largoExtra + largoComentario;
    }
    return (nombre) => {
        const a = archivos[nombre];
        if (!a) return null;
        const inicio = a.offsetLocal + 30 + buffer.readUInt16LE(a.offsetLocal + 26) + buffer.readUInt16LE(a.offsetLocal + 28);
        const datos = buffer.subarray(inicio, inicio + a.tamComprimido);
        if (a.metodo === 0) return datos.toString('utf8');
        if (a.metodo === 8) return zlib.inflateRawSync(datos).toString('utf8');
        throw new Error(`Compresión no soportada en ${nombre}`);
    };
}

const desescapar = (s) => s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');

// Texto de un <si> o <is>: une todos los <t> (texto con formato viene en varios "runs")
const textoDeNodo = (xml) => {
    let t = '';
    xml.replace(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g, (_, v) => { t += v; return ''; });
    return desescapar(t);
};

// Abre el libro y regresa { hojas: [{ nombre, rid }], leerFilas(hoja) }
function abrirLibro(buffer) {
    const leer = leerZip(buffer);
    const libro = leer('xl/workbook.xml');
    const rels = leer('xl/_rels/workbook.xml.rels');
    if (!libro || !rels) throw new Error('El archivo no es un Excel .xlsx válido');

    const hojas = [];
    libro.replace(/<sheet\b[^>]*>/g, (tag) => {
        const nombre = (tag.match(/\bname="([^"]*)"/) || [])[1];
        const rid = (tag.match(/\br:id="([^"]*)"/) || tag.match(/:id="([^"]*)"/) || [])[1];
        if (nombre) hojas.push({ nombre: desescapar(nombre), rid });
        return '';
    });

    let compartidos = null;
    const cargarCompartidos = () => {
        if (compartidos) return compartidos;
        compartidos = [];
        const xmlCompartidos = leer('xl/sharedStrings.xml');
        if (xmlCompartidos) xmlCompartidos.replace(/<si>([\s\S]*?)<\/si>/g, (_, si) => { compartidos.push(textoDeNodo(si)); return ''; });
        return compartidos;
    };

    const leerFilas = (hoja) => {
        let destino = null;
        rels.replace(/<Relationship\b[^>]*>/g, (tag) => {
            if ((tag.match(/\bId="([^"]*)"/) || [])[1] === hoja.rid) destino = (tag.match(/\bTarget="([^"]*)"/) || [])[1];
            return '';
        });
        if (!destino) throw new Error(`No se pudo ubicar la hoja '${hoja.nombre}' dentro del archivo`);
        const rutaHoja = destino.startsWith('/') ? destino.slice(1) : `xl/${destino.replace(/^\.\//, '')}`;
        const xmlHoja = leer(rutaHoja);
        if (!xmlHoja) throw new Error(`No se pudo leer la hoja '${hoja.nombre}'`);
        const textos = cargarCompartidos();

        const filas = [];
        xmlHoja.replace(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g, (_, attrs, contenido) => {
            const numero = Number((attrs.match(/\br="(\d+)"/) || [])[1]);
            const celdas = {};
            (contenido || '').replace(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g, (__, cAttrs, cCont) => {
                const ref = (cAttrs.match(/\br="([A-Z]+)\d+"/) || [])[1];
                if (!ref || !cCont) return '';
                const tipo = (cAttrs.match(/\bt="([^"]*)"/) || [])[1] || 'n';
                const v = (cCont.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
                let valor = null;
                if (tipo === 's') valor = v != null ? (textos[Number(v)] ?? null) : null;
                else if (tipo === 'inlineStr') valor = textoDeNodo(cCont);
                else if (tipo === 'str' || tipo === 'e') valor = v != null ? desescapar(v) : null;
                else if (tipo === 'b') valor = v === '1';
                else valor = v != null && v !== '' ? Number(v) : null;
                if (valor !== null && valor !== '') celdas[ref] = valor;
                return '';
            });
            if (numero) filas.push({ numero, celdas });
            return '';
        });
        return filas;
    };

    return { hojas, leerFilas };
}

function leerHojaXlsx(buffer, nombreHoja) {
    const { hojas, leerFilas } = abrirLibro(buffer);
    const buscado = String(nombreHoja).trim().toUpperCase();
    const hoja = hojas.find(h => h.nombre.trim().toUpperCase() === buscado);
    if (!hoja) throw new Error(`No se encontró la hoja '${nombreHoja}'. Hojas del archivo: ${hojas.map(h => h.nombre).join(', ')}`);
    return leerFilas(hoja);
}

// Todas las hojas del libro, en orden: [{ nombre, filas }]
function leerLibroXlsx(buffer) {
    const { hojas, leerFilas } = abrirLibro(buffer);
    return hojas.map(h => ({ nombre: h.nombre, filas: leerFilas(h) }));
}

module.exports = { leerHojaXlsx, leerLibroXlsx };

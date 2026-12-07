const fs = require('fs');
const path = require('path');

// Ruta del archivo CSV
const rutaCSV = path.join(__dirname, 'master.csv');

if (!fs.existsSync(rutaCSV)) {
    console.error(" ERROR: No se encontró el archivo 'master.csv' en esta carpeta. Colócalo aquí y vuelve a intentar.");
    process.exit(1);
}

// Función para procesar comas dentro de comillas
function parsearLineaCSV(linea) {
    let res = [], valor = '', dentroComillas = false;
    for (let c of linea) {
        if (c === '"') {
            dentroComillas = !dentroComillas;
        } else if (c === ',' && !dentroComillas) {
            res.push(valor.trim());
            valor = '';
        } else {
            valor += c;
        }
    }
    res.push(valor.trim());
    return res;
}

const contenido = fs.readFileSync(rutaCSV, 'utf-8');
const lineas = contenido.split(/\r?\n/).filter(l => l.trim().length > 0);

const mapaProyectos = {};
let ultimoNombre = '';
let ultimoCliente = '';

lineas.forEach(linea => {
    // Si es fila de encabezados o metadatos de KPA, la brinca
    if (linea.includes('K&P EMPAQUES') || linea.includes('MASTER INGENIERIA') || linea.startsWith(',,,,,,,,')) {
        return;
    }

    const col = parsearLineaCSV(linea);

    // Ignora la fila de títulos de columna
    if (col[0] === 'CLIENTE' || col[1] === 'NOMBRE DEL PRODUCTO') return;

    let cliente = col[0] || ultimoCliente;
    let nombreProd = col[1];
    let ref = (col[4] || '').replace(/['"]/g, '').trim();
    let comp = (col[19] || '').replace(/['"]/g, '').trim();

    if (nombreProd && nombreProd !== '') ultimoNombre = nombreProd;
    if (cliente && cliente !== '') ultimoCliente = cliente;

    // Si la referencia está vacía, busca si viene un EXP en el nombre
    if (!ref || ref === '0' || ref === 'NA') {
        const matchExp = (nombreProd || '').match(/EXP[0-9A-Z.-]+/i);
        if (matchExp) ref = matchExp[0];
    }

    if (!ref || ref === '0') return;

    const idProyecto = ref.toUpperCase();

    if (!mapaProyectos[idProyecto]) {
        let descripcionLimpia = ultimoNombre || idProyecto;
        if (ultimoCliente && !descripcionLimpia.includes(ultimoCliente)) {
            descripcionLimpia += ` (${ultimoCliente})`;
        }
        mapaProyectos[idProyecto] = {
            id: idProyecto,
            desc: descripcionLimpia.replace(/\s+/g, ' ').trim(),
            componentes: new Set()
        };
    }

    if (comp && comp !== '0' && comp !== 'NA') {
        mapaProyectos[idProyecto].componentes.add(comp.toUpperCase());
    }
});

// Convierte a formato JSON limpio
const resultadoFinal = Object.values(mapaProyectos).map(p => ({
    id: p.id,
    desc: p.desc,
    comp: Array.from(p.componentes).join(', ') || 'GENERAL'
}));

// Guarda en proyectosMaster.json
fs.writeFileSync(path.join(__dirname, 'proyectosMaster.json'), JSON.stringify(resultadoFinal, null, 2), 'utf-8');

console.log(`\n======================================================`);
console.log(` ¡LISTO! Se procesaron ${resultadoFinal.length} proyectos completos.`);
console.log(` Archivo 'proyectosMaster.json' actualizado con éxito.`);
console.log(`======================================================\n`);
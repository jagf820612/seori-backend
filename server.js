require('dotenv').config();
const express = require('express');
const path = require('path');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

io.on('connection', () => {
    console.log('🔌 ¡Una pantalla se ha conectado al sistema en vivo!');
});

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'frontend')));

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const CATEGORIAS_ENTREGA_DIRECTA = [6, 7]; // 6: K-Merch, 7: Tienda de Conveniencia

const inicioDiaColombiaISO = () => {
    const ahora = new Date();
    const col = new Date(ahora.getTime() - (5 * 60 * 60 * 1000));
    col.setUTCHours(0, 0, 0, 0);
    return new Date(col.getTime() + (5 * 60 * 60 * 1000)).toISOString();
};

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'frontend', 'login.html'));
});

app.get('/api/categorias', async (req, res) => {
    try {
        const { data, error } = await supabase.from('categorias').select('*').order('id', { ascending: true });
        if (error) throw error;
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/productos/codigo/:codigo', async (req, res) => {
    try {
        const codigo = (req.params.codigo || '').trim();
        if (!codigo) return res.status(400).json({ error: 'Código de barras inválido' });

        const { data, error } = await supabase
            .from('producto_variantes')
            .select(`
                id, producto_id, nombre_variante, precio, stock_actual, stock_minimo, codigo_barras,
                productos!inner ( id, nombre_producto, categoria_id, disponible, controla_inventario )
            `)
            .eq('codigo_barras', codigo)
            .single();

        if (error || !data) return res.status(404).json({ error: 'Producto no encontrado con ese código' });
        res.json(data);
    } catch (error) {
        res.status(404).json({ error: 'Producto no encontrado con ese código' });
    }
});

app.get('/api/menu', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('productos')
            .select(`
                id, nombre_producto, categoria_id, controla_inventario,
                producto_variantes ( id, nombre_variante, precio, stock_actual, codigo_barras )
            `)
            .eq('disponible', true);

        if (error) throw error;
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/pedidos', async (req, res) => {
    try {
        const { total, metodo_pago, detalles, turno_id, observaciones, celular_cliente, premios_canjeados } = req.body;
        const fecha_hora = new Date().toISOString();

        if (!Array.isArray(detalles) || detalles.length === 0) {
            return res.status(400).json({ error: 'El pedido no tiene productos' });
        }

        const variantesInfoMap = new Map();
        const demandaPorVariante = new Map();

        for (const item of detalles) {
            if (item.variante_id) {
                const cant = parseInt(item.cantidad, 10) || 0;
                if (cant <= 0) return res.status(400).json({ error: 'Cantidad inválida en uno de los productos' });
                demandaPorVariante.set(item.variante_id, (demandaPorVariante.get(item.variante_id) || 0) + cant);
            }
        }

        for (const [varianteId, cantidadSolicitada] of demandaPorVariante.entries()) {
            const { data: varianteData, error: varErr } = await supabase
                .from('producto_variantes')
                .select(`id, nombre_variante, stock_actual, productos ( id, nombre_producto, categoria_id, controla_inventario )`)
                .eq('id', varianteId)
                .single();

            if (varErr || !varianteData) return res.status(400).json({ error: `Variante #${varianteId} no encontrada` });
            variantesInfoMap.set(varianteId, varianteData);

            if (varianteData.productos?.controla_inventario) {
                const stockActual = parseInt(varianteData.stock_actual, 10) || 0;
                if (stockActual < cantidadSolicitada) {
                    return res.status(409).json({
                        error: `Stock insuficiente para "${varianteData.productos.nombre_producto} (${varianteData.nombre_variante})". Disponible: ${stockActual}, solicitado: ${cantidadSolicitada}.`
                    });
                }
            }
        }

        const { data: pedido, error: errorPedido } = await supabase
            .from('pedidos')
            .insert([{ turno_id, fecha_hora, total, metodo_pago, estado: 'Pendiente', observaciones: observaciones || '' }])
            .select()
            .single();
        if (errorPedido) throw errorPedido;

        const { error: errorDetalles } = await supabase
            .from('detalle_pedidos')
            .insert(detalles.map(item => ({
                pedido_id: pedido.id,
                producto_variante_id: item.variante_id,
                cantidad: item.cantidad,
                subtotal: item.subtotal,
                notas_especiales: item.notas || ''
            })));
        if (errorDetalles) throw errorDetalles;

        for (const [varianteId, cantidadDescontar] of demandaPorVariante.entries()) {
            const varianteData = variantesInfoMap.get(varianteId);
            if (varianteData?.productos?.controla_inventario) {
                const nuevoStock = (parseInt(varianteData.stock_actual, 10) || 0) - cantidadDescontar;
                await supabase.from('producto_variantes').update({ stock_actual: nuevoStock }).eq('id', varianteId);
                await supabase.from('kardex_inventario').insert([{
                    variante_id: varianteId,
                    tipo_movimiento: 'Salida',
                    cantidad: cantidadDescontar,
                    fecha_hora,
                    motivo: `Venta POS (Pedido #${pedido.id})`
                }]);
            }
        }

        let detallesParaCocina = [];
        let soloEntregaDirecta = true;
        for (const item of detalles) {
            const catId = item.variante_id ? variantesInfoMap.get(item.variante_id)?.productos?.categoria_id : null;
            if (catId && !CATEGORIAS_ENTREGA_DIRECTA.includes(catId)) {
                detallesParaCocina.push(item);
                soloEntregaDirecta = false;
            }
        }

        if (soloEntregaDirecta) {
            await supabase.from('pedidos').update({ estado: 'Completado' }).eq('id', pedido.id);
        }
        if (detallesParaCocina.length > 0) {
            io.emit('nuevo-pedido', { pedido_id: pedido.id, observaciones: pedido.observaciones, detalles: detallesParaCocina });
        }

        const premiosAProcesar = premios_canjeados || [];
        if (celular_cliente && celular_cliente.trim() !== '') {
            const celular = celular_cliente.trim();
            const stickersGanados = total >= 14000 ? 1 : 0;
            const stickersGastados = premiosAProcesar.reduce((sum, p) => sum + p.costo_stickers, 0);

            const { data: clienteExistente } = await supabase
                .from('clientes').select('cantidad_stickers').eq('celular', celular).single();

            if (clienteExistente) {
                await supabase.from('clientes')
                    .update({ cantidad_stickers: clienteExistente.cantidad_stickers + stickersGanados - stickersGastados })
                    .eq('celular', celular);
            } else if (stickersGanados > 0) {
                await supabase.from('clientes').insert([{ celular, cantidad_stickers: 1 }]);
            }

            if (premiosAProcesar.length > 0) {
                await supabase.from('historial_canjes').insert(
                    premiosAProcesar.map(p => ({ celular_cliente: celular, premio_id: p.premio_id, turno_id }))
                );
            }
        }

        res.json({ mensaje: '¡Venta registrada!', pedido_id: pedido.id });
    } catch (error) {
        console.error("Error al registrar la venta:", error);
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/pedidos/pendientes', async (req, res) => {
    try {
        const { data: pedidos, error } = await supabase
            .from('pedidos')
            .select(`id, estado, observaciones, detalle_pedidos ( cantidad, notas_especiales, producto_variantes ( nombre_variante, productos ( nombre_producto, categoria_id ) ) )`)
            .eq('estado', 'Pendiente')
            .order('fecha_hora', { ascending: true });
        if (error) throw error;

        const pedidosFormateados = [];
        for (const pedido of pedidos) {
            const detallesParaCocina = pedido.detalle_pedidos
                .filter(d => !CATEGORIAS_ENTREGA_DIRECTA.includes(d.producto_variantes?.productos?.categoria_id))
                .map(d => ({
                    cantidad: d.cantidad,
                    nombre: d.producto_variantes?.productos?.nombre_producto,
                    variante: d.producto_variantes?.nombre_variante,
                    notas: d.notas_especiales
                }));
            if (detallesParaCocina.length > 0) {
                pedidosFormateados.push({ pedido_id: pedido.id, observaciones: pedido.observaciones, detalles: detallesParaCocina });
            }
        }
        res.json(pedidosFormateados);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/pedidos/historial-hoy', async (req, res) => {
    try {
        const { data: pedidos, error } = await supabase
            .from('pedidos')
            .select(`id, estado, fecha_hora, observaciones, detalle_pedidos ( cantidad, notas_especiales, producto_variantes ( nombre_variante, productos ( nombre_producto, categoria_id ) ) )`)
            .gte('fecha_hora', inicioDiaColombiaISO())
            .order('fecha_hora', { ascending: false });
        if (error) throw error;

        const historialFormateado = [];
        for (const pedido of pedidos) {
            const detallesParaCocina = pedido.detalle_pedidos
                .filter(d => !CATEGORIAS_ENTREGA_DIRECTA.includes(d.producto_variantes?.productos?.categoria_id))
                .map(d => ({
                    cantidad: d.cantidad,
                    nombre: d.producto_variantes?.productos?.nombre_producto,
                    variante: d.producto_variantes?.nombre_variante,
                    notas: d.notas_especiales
                }));
            if (detallesParaCocina.length > 0) {
                historialFormateado.push({
                    pedido_id: pedido.id,
                    estado: pedido.estado,
                    hora: new Date(pedido.fecha_hora).toLocaleTimeString('es-CO', { timeZone: 'America/Bogota', hour: '2-digit', minute: '2-digit' }),
                    observaciones: pedido.observaciones,
                    detalles: detallesParaCocina
                });
            }
        }
        res.json(historialFormateado);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/pedidos/historial-caja-hoy', async (req, res) => {
    try {
        const { data: pedidos, error } = await supabase
            .from('pedidos')
            .select(`
                id, turno_id, estado, fecha_hora, total, metodo_pago, observaciones,
                detalle_pedidos (
                    id, producto_variante_id, cantidad, subtotal, notas_especiales,
                    producto_variantes (
                        id, nombre_variante, precio,
                        productos ( id, nombre_producto, categoria_id, controla_inventario )
                    )
                )
            `)
            .gte('fecha_hora', inicioDiaColombiaISO())
            .order('fecha_hora', { ascending: false });
        if (error) throw error;

        res.json(pedidos.map(pedido => ({
            pedido_id: pedido.id,
            turno_id: pedido.turno_id,
            estado: pedido.estado,
            hora: new Date(pedido.fecha_hora).toLocaleTimeString('es-CO', { timeZone: 'America/Bogota', hour: '2-digit', minute: '2-digit' }),
            total: pedido.total,
            metodo_pago: pedido.metodo_pago,
            observaciones: pedido.observaciones,
            detalles: (pedido.detalle_pedidos || []).map(d => ({
                detalle_id: d.id,
                variante_id: d.producto_variante_id,
                cantidad: d.cantidad,
                subtotal: d.subtotal,
                precio_unitario: Number(d.cantidad) > 0 ? Math.round((Number(d.subtotal) || 0) / Number(d.cantidad)) : (Number(d.producto_variantes?.precio) || 0),
                nombre: d.producto_variantes?.productos?.nombre_producto,
                variante: d.producto_variantes?.nombre_variante,
                categoria_id: d.producto_variantes?.productos?.categoria_id ?? null,
                controla_inventario: !!d.producto_variantes?.productos?.controla_inventario,
                notas: d.notas_especiales
            }))
        })));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/pedidos/:id', async (req, res) => {
    try {
        const pedidoId = parseInt(req.params.id, 10);
        const { metodo_pago, observaciones, detalles } = req.body;

        if (!pedidoId) return res.status(400).json({ error: 'ID de pedido inválido' });
        if (!metodo_pago || !String(metodo_pago).trim()) {
            return res.status(400).json({ error: 'Debes indicar un método de pago válido' });
        }
        if (!Array.isArray(detalles) || detalles.length === 0) {
            return res.status(400).json({ error: 'El pedido debe tener al menos un producto' });
        }

        const { data: pedidoExistente, error: errPedido } = await supabase
            .from('pedidos')
            .select('id, estado')
            .eq('id', pedidoId)
            .maybeSingle();
        if (errPedido) throw errPedido;
        if (!pedidoExistente) return res.status(404).json({ error: 'Pedido no encontrado' });

        const { data: detallesAnteriores, error: errAnt } = await supabase
            .from('detalle_pedidos')
            .select('producto_variante_id, cantidad')
            .eq('pedido_id', pedidoId);
        if (errAnt) throw errAnt;

        const anteriorPorVariante = new Map();
        for (const d of (detallesAnteriores || [])) {
            if (d.producto_variante_id) {
                const varId = parseInt(d.producto_variante_id, 10);
                anteriorPorVariante.set(varId, (anteriorPorVariante.get(varId) || 0) + (parseInt(d.cantidad, 10) || 0));
            }
        }

        const nuevoPorVariante = new Map();
        const lineasNormalizadas = [];
        let nuevoTotal = 0;

        for (const item of detalles) {
            const varId = item.variante_id ? parseInt(item.variante_id, 10) : null;
            const cant = parseInt(item.cantidad, 10) || 0;
            const sub = parseFloat(item.subtotal);
            if (cant <= 0) {
                return res.status(400).json({ error: 'La cantidad de cada producto debe ser mayor a 0' });
            }

            let subtotalFinal = Number.isFinite(sub) && sub >= 0 ? sub : 0;
            if (varId && (!Number.isFinite(sub) || sub === 0)) {
                const { data: varPrecio } = await supabase
                    .from('producto_variantes')
                    .select('precio')
                    .eq('id', varId)
                    .maybeSingle();
                if (varPrecio) {
                    subtotalFinal = (parseFloat(varPrecio.precio) || 0) * cant;
                }
            }

            nuevoTotal += subtotalFinal;
            if (varId) {
                nuevoPorVariante.set(varId, (nuevoPorVariante.get(varId) || 0) + cant);
            }

            lineasNormalizadas.push({
                pedido_id: pedidoId,
                producto_variante_id: varId,
                cantidad: cant,
                subtotal: subtotalFinal,
                notas_especiales: item.notas || ''
            });
        }

        const todasVariantes = new Set([...anteriorPorVariante.keys(), ...nuevoPorVariante.keys()]);
        const infoVariantesMap = new Map();

        for (const varId of todasVariantes) {
            const { data: varInfo, error: errVar } = await supabase
                .from('producto_variantes')
                .select(`id, nombre_variante, stock_actual, productos ( id, nombre_producto, categoria_id, controla_inventario )`)
                .eq('id', varId)
                .maybeSingle();
            if (errVar) throw errVar;
            if (!varInfo) return res.status(400).json({ error: `Variante #${varId} no encontrada` });
            infoVariantesMap.set(varId, varInfo);

            const cantAnterior = anteriorPorVariante.get(varId) || 0;
            const cantNueva = nuevoPorVariante.get(varId) || 0;
            const deltaVenta = cantNueva - cantAnterior;

            if (deltaVenta > 0 && varInfo.productos?.controla_inventario) {
                const stockActual = parseInt(varInfo.stock_actual, 10) || 0;
                if (stockActual < deltaVenta) {
                    return res.status(409).json({
                        error: `Stock insuficiente para "${varInfo.productos.nombre_producto} (${varInfo.nombre_variante})". Disponible: ${stockActual}, adicional solicitado: ${deltaVenta}.`
                    });
                }
            }
        }

        const { data: pedidoActualizado, error: errUpd } = await supabase
            .from('pedidos')
            .update({
                total: nuevoTotal,
                metodo_pago: String(metodo_pago).trim(),
                observaciones: observaciones || ''
            })
            .eq('id', pedidoId)
            .select()
            .single();
        if (errUpd) throw errUpd;

        const { error: errDelDet } = await supabase
            .from('detalle_pedidos')
            .delete()
            .eq('pedido_id', pedidoId);
        if (errDelDet) throw errDelDet;

        const { error: errInsDet } = await supabase
            .from('detalle_pedidos')
            .insert(lineasNormalizadas);
        if (errInsDet) throw errInsDet;

        const ahoraIso = new Date().toISOString();
        for (const varId of todasVariantes) {
            const varInfo = infoVariantesMap.get(varId);
            if (!varInfo?.productos?.controla_inventario) continue;

            const cantAnterior = anteriorPorVariante.get(varId) || 0;
            const cantNueva = nuevoPorVariante.get(varId) || 0;
            const deltaVenta = cantNueva - cantAnterior;

            if (deltaVenta !== 0) {
                const stockActual = parseInt(varInfo.stock_actual, 10) || 0;
                const nuevoStock = stockActual - deltaVenta;
                await supabase
                    .from('producto_variantes')
                    .update({ stock_actual: nuevoStock })
                    .eq('id', varId);

                await supabase
                    .from('kardex_inventario')
                    .insert([{
                        variante_id: varId,
                        tipo_movimiento: deltaVenta > 0 ? 'Salida' : 'Entrada',
                        cantidad: Math.abs(deltaVenta),
                        fecha_hora: ahoraIso,
                        motivo: `Edición de venta (Pedido #${pedidoId}): ${cantAnterior} -> ${cantNueva} uds`
                    }]);
            }
        }

        res.json({ mensaje: '¡Pedido actualizado e inventario ajustado!', pedido: pedidoActualizado });
    } catch (error) {
        console.error("Error al editar pedido:", error);
        res.status(500).json({ error: error.message });
    }
});

app.delete('/api/pedidos/:id', async (req, res) => {
    try {
        const pedidoId = parseInt(req.params.id, 10);
        if (!pedidoId) return res.status(400).json({ error: 'ID de pedido inválido' });

        const { data: pedidoExistente, error: errPedido } = await supabase
            .from('pedidos')
            .select('id')
            .eq('id', pedidoId)
            .maybeSingle();
        if (errPedido) throw errPedido;
        if (!pedidoExistente) return res.status(404).json({ error: 'Pedido no encontrado' });

        const { data: detalles, error: errDet } = await supabase
            .from('detalle_pedidos')
            .select(`
                producto_variante_id, cantidad,
                producto_variantes (
                    id, stock_actual,
                    productos ( id, nombre_producto, categoria_id, controla_inventario )
                )
            `)
            .eq('pedido_id', pedidoId);
        if (errDet) throw errDet;

        const devolverPorVariante = new Map();
        for (const d of (detalles || [])) {
            const varId = d.producto_variante_id ? parseInt(d.producto_variante_id, 10) : null;
            const cant = parseInt(d.cantidad, 10) || 0;
            if (varId && cant > 0 && d.producto_variantes?.productos?.controla_inventario) {
                devolverPorVariante.set(varId, (devolverPorVariante.get(varId) || 0) + cant);
            }
        }

        const ahoraIso = new Date().toISOString();
        for (const [varId, cantDevolver] of devolverPorVariante.entries()) {
            const { data: varActual, error: errVar } = await supabase
                .from('producto_variantes')
                .select('stock_actual')
                .eq('id', varId)
                .single();
            if (errVar) throw errVar;

            const nuevoStock = (parseInt(varActual.stock_actual, 10) || 0) + cantDevolver;
            const { error: errUpdStock } = await supabase
                .from('producto_variantes')
                .update({ stock_actual: nuevoStock })
                .eq('id', varId);
            if (errUpdStock) throw errUpdStock;

            const { error: errKardex } = await supabase
                .from('kardex_inventario')
                .insert([{
                    variante_id: varId,
                    tipo_movimiento: 'Entrada',
                    cantidad: cantDevolver,
                    fecha_hora: ahoraIso,
                    motivo: `Eliminación/anulación de venta (Pedido #${pedidoId})`
                }]);
            if (errKardex) throw errKardex;
        }

        const { error: errDelDet } = await supabase
            .from('detalle_pedidos')
            .delete()
            .eq('pedido_id', pedidoId);
        if (errDelDet) throw errDelDet;

        const { error: errDelPed } = await supabase
            .from('pedidos')
            .delete()
            .eq('id', pedidoId);
        if (errDelPed) throw errDelPed;

        res.json({ mensaje: `Pedido #${pedidoId} eliminado e inventario actualizado.` });
    } catch (error) {
        console.error("Error al eliminar pedido:", error);
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/cuadre', async (req, res) => {
    try {
        const { data: pedidos, error } = await supabase
            .from('pedidos').select('total, metodo_pago').gte('fecha_hora', inicioDiaColombiaISO());
        if (error) throw error;

        const reporte = { Efectivo: 0, Nequi: 0, QR: 0, Mixto: 0, Total_General: 0, Cantidad_Pedidos: pedidos.length };
        pedidos.forEach(p => {
            const monto = parseFloat(p.total) || 0;
            const metodo = (p.metodo_pago || '').trim().toLowerCase();
            if (metodo === 'efectivo') reporte.Efectivo += monto;
            else if (metodo === 'nequi') reporte.Nequi += monto;
            else if (metodo === 'qr' || metodo === 'qr bold') reporte.QR += monto;
            else if (metodo === 'mixto') reporte.Mixto += monto;
            reporte.Total_General += monto;
        });
        res.json(reporte);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/pedidos/:id/completar', async (req, res) => {
    try {
        const { error } = await supabase.from('pedidos').update({ estado: 'Completado' }).eq('id', req.params.id);
        if (error) throw error;
        res.json({ mensaje: 'Pedido marcado como listo exitosamente' });
    } catch (error) {
        res.status(500).json({ error: 'Error interno al actualizar el estado' });
    }
});

app.post('/api/login', async (req, res) => {
    try {
        const { usuario, password } = req.body;
        const { data: user, error } = await supabase
            .from('usuarios').select('*').eq('nombre', usuario).eq('pin_seguridad', password).single();
        if (error || !user) return res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
        res.json({ mensaje: '¡Bienvenido!', id: user.id, rol: user.rol, usuario: user.nombre });
    } catch (error) {
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// --- TURNOS ---
app.get('/api/turnos/activo', async (req, res) => {
    try {
        const { data, error } = await supabase.from('turnos_caja').select('*').eq('estado', 'Abierto').maybeSingle();
        if (error) throw error;
        res.json({ activo: !!data, turno: data });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/turnos/abrir', async (req, res) => {
    try {
        const { usuario_id, monto_base_apertura } = req.body;
        const { data, error } = await supabase
            .from('turnos_caja')
            .insert([{ usuario_id, monto_base_apertura, fecha_apertura: new Date().toISOString(), estado: 'Abierto' }])
            .select().single();
        if (error) throw error;
        res.json({ mensaje: 'Caja abierta con éxito', turno: data });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/turnos/cerrar', async (req, res) => {
    try {
        const { turno_id, efectivo_fisico_contado, notas_cierre } = req.body;
        const { data: turno, error: errorTurno } = await supabase
            .from('turnos_caja')
            .select('monto_base_apertura')
            .eq('id', turno_id)
            .single();
        if (errorTurno) throw errorTurno;

        const { data: pedidos, error: errorPedidos } = await supabase
            .from('pedidos')
            .select('total, metodo_pago, observaciones')
            .eq('turno_id', turno_id);
        if (errorPedidos) throw errorPedidos;

        let ventas_efectivo = 0;
        let ventas_transferencia = 0;
        let ventas_qr = 0;
        let ventas_mixto = 0;
        let cantidad_mixto = 0;
        let efectivo_en_mixto = 0;
        let transferencia_en_mixto = 0;

        (pedidos || []).forEach(p => {
            const monto = parseFloat(p.total) || 0;
            const metodo = (p.metodo_pago || '').trim().toLowerCase();

            if (metodo === 'efectivo') ventas_efectivo += monto;
            else if (metodo === 'transferencia') ventas_transferencia += monto;
            else if (metodo === 'qr' || metodo === 'qr bold') ventas_qr += monto;
            else if (metodo === 'mixto') {
                ventas_mixto += monto;
                cantidad_mixto += 1;

                const obs = String(p.observaciones || '');
                const mEf = obs.match(/\[MIXTO\s+EF:\s*([0-9.]+)/i);
                const mTr = obs.match(/TR:\s*([0-9.]+)/i);
                if (mEf || mTr) {
                    efectivo_en_mixto += parseFloat(mEf?.[1] || 0) || 0;
                    transferencia_en_mixto += parseFloat(mTr?.[1] || 0) || 0;
                }
            }
        });

        const baseInicial = parseFloat(turno.monto_base_apertura) || 0;
        const efectivo_teorico = baseInicial + ventas_efectivo;

        const { data: turnoCerrado, error: errorUpdate } = await supabase
            .from('turnos_caja')
            .update({
                fecha_cierre: new Date().toISOString(),
                estado: 'Cerrado',
                total_ventas_efectivo: ventas_efectivo,
                total_ventas_transferencia: ventas_transferencia,
                total_ventas_qr: ventas_qr,
                total_gastos_caja: 0,
                efectivo_teorico,
                efectivo_fisico_contado,
                descuadre: efectivo_fisico_contado - efectivo_teorico,
                notas_cierre: notas_cierre || ''
            })
            .eq('id', turno_id)
            .select()
            .single();
        if (errorUpdate) throw errorUpdate;

        res.json({
            mensaje: 'Turno cerrado',
            turno: turnoCerrado,
            resumen_mixto: {
                cantidad: cantidad_mixto,
                total: ventas_mixto,
                efectivo: efectivo_en_mixto,
                transferencia: transferencia_en_mixto
            }
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/turnos', async (req, res) => {
    try {
        const { data, error } = await supabase.from('turnos_caja').select('*').order('fecha_apertura', { ascending: false }).limit(30);
        if (error) throw error;
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// --- PRODUCTOS E INVENTARIO ---
app.put('/api/productos/:id/estado', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('productos').update({ disponible: req.body.disponible }).eq('id', req.params.id).select().single();
        if (error) throw error;
        res.json({ mensaje: 'Estado actualizado correctamente', producto: data });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/variantes/:id/precio', async (req, res) => {
    try {
        const varianteId = parseInt(req.params.id, 10);
        const nuevoPrecio = parseFloat(req.body.precio);

        if (!varianteId || !Number.isFinite(nuevoPrecio) || nuevoPrecio < 0) {
            return res.status(400).json({ error: 'Precio inválido' });
        }

        const { data, error } = await supabase
            .from('producto_variantes')
            .update({ precio: nuevoPrecio })
            .eq('id', varianteId)
            .select()
            .maybeSingle();

        if (error) throw error;
        if (!data) return res.status(404).json({ error: 'Variante no encontrada' });

        res.json({ mensaje: 'Precio actualizado correctamente', variante: data });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/productos', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('productos')
            .select(`id, nombre_producto, categoria_id, disponible, controla_inventario, imagen, producto_variantes ( id, nombre_variante, precio, stock_actual, stock_minimo, codigo_barras )`);
        if (error) throw error;
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// NUEVO: VALORIZACIÓN DE INVENTARIO (CATEGORÍAS 6 Y 7) CON ÚLTIMO COSTO DE COMPRA
app.get('/api/inventario/valorizacion', async (req, res) => {
    try {
        const [{ data: categorias, error: errCat }, { data: productos, error: errProd }, { data: comprasDet, error: errComp }] = await Promise.all([
            supabase.from('categorias').select('id, nombre'),
            supabase
                .from('productos')
                .select(`
                    id, nombre_producto, categoria_id, controla_inventario,
                    producto_variantes ( id, nombre_variante, precio, stock_actual, codigo_barras )
                `)
                .in('categoria_id', [6, 7]),
            supabase
                .from('detalle_compras')
                .select(`id, producto_variante_id, costo_unitario, compra_id, compras ( fecha_compra )`)
                .order('id', { ascending: false })
        ]);

        if (errCat) throw errCat;
        if (errProd) throw errProd;
        if (errComp) throw errComp;

        const categoriasMap = {};
        (categorias || []).forEach(c => { categoriasMap[c.id] = c.nombre; });

        // Guardar únicamente el último costo de compra registrado por variante
        const ultimoCostoMap = new Map();
        for (const d of (comprasDet || [])) {
            const varId = d.producto_variante_id;
            if (!varId) continue;

            const fechaMs = d.compras?.fecha_compra ? new Date(d.compras.fecha_compra).getTime() : 0;
            const costo = parseFloat(d.costo_unitario) || 0;
            const prev = ultimoCostoMap.get(varId);

            if (!prev || fechaMs > prev.fechaMs || (fechaMs === prev.fechaMs && d.id > prev.detId)) {
                ultimoCostoMap.set(varId, {
                    costo,
                    fechaMs,
                    detId: d.id,
                    fecha_compra: d.compras?.fecha_compra || null
                });
            }
        }

        const items = [];
        let totalCompra = 0;
        let totalVenta = 0;
        let totalUnidades = 0;
        let sinCostoCompra = 0;

        for (const prod of (productos || [])) {
            if (!prod.controla_inventario) continue;
            const nombreCategoria = categoriasMap[prod.categoria_id] || `Categoría ${prod.categoria_id}`;

            for (const v of (prod.producto_variantes || [])) {
                const cantidad = parseInt(v.stock_actual, 10) || 0;
                if (cantidad <= 0) continue;

                const infoCosto = ultimoCostoMap.get(v.id);
                const vrCompraUnit = infoCosto ? infoCosto.costo : 0;
                const tieneCosto = !!infoCosto;
                if (!tieneCosto) sinCostoCompra++;

                const vrVentaUnit = parseFloat(v.precio) || 0;
                const vrTotalCompra = cantidad * vrCompraUnit;
                const vrTotalVenta = cantidad * vrVentaUnit;

                totalCompra += vrTotalCompra;
                totalVenta += vrTotalVenta;
                totalUnidades += cantidad;

                items.push({
                    producto_id: prod.id,
                    variante_id: v.id,
                    categoria_id: prod.categoria_id,
                    categoria_nombre: nombreCategoria,
                    codigo_barras: v.codigo_barras || '',
                    producto: prod.nombre_producto,
                    variante: v.nombre_variante,
                    cantidad,
                    tiene_costo: tieneCosto,
                    fecha_ultima_compra: infoCosto?.fecha_compra || null,
                    vr_compra_unitario: vrCompraUnit,
                    vr_total_compra: vrTotalCompra,
                    vr_venta_unitario: vrVentaUnit,
                    vr_total_venta: vrTotalVenta
                });
            }
        }

        items.sort((a, b) => {
            if (a.categoria_id !== b.categoria_id) return a.categoria_id - b.categoria_id;
            return a.producto.localeCompare(b.producto, 'es');
        });

        res.json({
            resumen: {
                total_items: items.length,
                total_unidades: totalUnidades,
                total_compra: totalCompra,
                total_venta: totalVenta,
                utilidad_estimada: totalVenta - totalCompra,
                sin_costo_compra: sinCostoCompra
            },
            items
        });
    } catch (error) {
        console.error("Error en valorización de inventario:", error);
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/productos', async (req, res) => {
    try {
        const { nombre_producto, categoria_id, nombre_categoria, disponible, controla_inventario, imagen, variantes } = req.body;
        const nombreLimpio = (nombre_producto || '').trim();
        let catId = parseInt(categoria_id, 10);
        let categoriaCreada = null;

        if ((!catId || isNaN(catId)) && nombre_categoria && nombre_categoria.trim()) {
            const catLimpia = nombre_categoria.trim();
            const { data: catsExistentes, error: errCats } = await supabase.from('categorias').select('id, nombre');
            if (errCats) throw errCats;

            const matchCat = (catsExistentes || []).find(
                c => (c.nombre || '').trim().toLowerCase() === catLimpia.toLowerCase()
            );

            if (matchCat) {
                catId = matchCat.id;
            } else {
                const { data: nuevaCat, error: errNuevaCat } = await supabase
                    .from('categorias')
                    .insert([{ nombre: catLimpia }])
                    .select()
                    .single();
                if (errNuevaCat) throw errNuevaCat;
                catId = nuevaCat.id;
                categoriaCreada = nuevaCat;
            }
        }

        if (!nombreLimpio || !catId) {
            return res.status(400).json({ error: 'Nombre del producto y categoría son obligatorios' });
        }

        if (Array.isArray(variantes)) {
            for (const v of variantes) {
                const cod = (v.codigo_barras || '').trim();
                if (cod) {
                    const { data: codExistente } = await supabase
                        .from('producto_variantes')
                        .select('id, nombre_variante, productos ( nombre_producto )')
                        .eq('codigo_barras', cod).maybeSingle();
                    if (codExistente) {
                        return res.status(409).json({
                            error: `El código de barras "${cod}" ya pertenece a "${codExistente.productos?.nombre_producto || 'Producto'} (${codExistente.nombre_variante})".`
                        });
                    }
                }
            }
        }

        const { data: candidatos } = await supabase.from('productos').select('id, nombre_producto').eq('categoria_id', catId);
        const maestroExistente = (candidatos || []).find(c => (c.nombre_producto || '').trim().toLowerCase() === nombreLimpio.toLowerCase());

        let productoMaestro = maestroExistente;
        let agrupado = false;

        if (maestroExistente) {
            agrupado = true;
            const updateFields = {};
            if (typeof disponible === 'boolean') updateFields.disponible = disponible;
            if (typeof controla_inventario === 'boolean') updateFields.controla_inventario = controla_inventario;
            if (imagen) updateFields.imagen = imagen;
            if (Object.keys(updateFields).length > 0) {
                await supabase.from('productos').update(updateFields).eq('id', maestroExistente.id);
            }
        } else {
            const { data: prodData, error: prodError } = await supabase
                .from('productos')
                .insert([{
                    nombre_producto: nombreLimpio,
                    categoria_id: catId,
                    disponible: disponible !== undefined ? disponible : true,
                    controla_inventario: controla_inventario !== undefined ? controla_inventario : true,
                    imagen: imagen || ''
                }])
                .select().single();
            if (prodError) throw prodError;
            productoMaestro = prodData;
        }

        let variantesCreadas = [];
        if (variantes && variantes.length > 0) {
            const { data: varData, error: varError } = await supabase
                .from('producto_variantes')
                .insert(variantes.map(v => ({
                    producto_id: productoMaestro.id,
                    nombre_variante: (v.nombre_variante || 'Única').trim(),
                    precio: parseFloat(v.precio) || 0,
                    stock_actual: parseInt(v.stock_actual, 10) || 0,
                    stock_minimo: parseInt(v.stock_minimo, 10) || 0,
                    codigo_barras: (v.codigo_barras || '').trim() || null
                })))
                .select();
            if (varError) throw varError;
            variantesCreadas = varData || [];
        }

        res.json({
            mensaje: agrupado ? 'Variante agregada dentro del producto existente' : 'Producto y variantes creados con éxito',
            agrupado,
            categoria_id: catId,
            categoria_creada: categoriaCreada,
            producto: productoMaestro,
            variantes: variantesCreadas
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/productos/masivo', async (req, res) => {
    try {
        if (!Array.isArray(req.body) || req.body.length === 0) {
            return res.status(400).json({ error: 'No se recibieron productos para cargar' });
        }

        for (let idx = 0; idx < req.body.length; idx++) {
            const item = req.body[idx];
            const nombreLimpio = (item.nombre_producto || '').trim();
            const catId = parseInt(item.categoria_id, 10);
            const precioNum = parseFloat(item.precio);
            const codBarras = (item.codigo_barras || '').trim() || null;

            if (!nombreLimpio || !catId || !Number.isFinite(precioNum) || precioNum < 0) {
                return res.status(400).json({
                    error: `Fila ${idx + 2} inválida: verifica nombre_producto, categoria_id y precio.`
                });
            }

            if (codBarras) {
                const { data: codExistente } = await supabase
                    .from('producto_variantes')
                    .select('id, nombre_variante, productos ( nombre_producto )')
                    .eq('codigo_barras', codBarras)
                    .maybeSingle();
                if (codExistente) {
                    return res.status(409).json({
                        error: `El código de barras "${codBarras}" ya pertenece a "${codExistente.productos?.nombre_producto || 'Producto'} (${codExistente.nombre_variante})".`
                    });
                }
            }

            let { data: productoExistente } = await supabase
                .from('productos').select('id').eq('nombre_producto', nombreLimpio).eq('categoria_id', catId).maybeSingle();

            let idProductoMaestro = productoExistente?.id;
            if (!idProductoMaestro) {
                const { data: prodData, error: prodError } = await supabase
                    .from('productos')
                    .insert([{ nombre_producto: nombreLimpio, categoria_id: catId, disponible: true, controla_inventario: true, imagen: '' }])
                    .select().single();
                if (prodError) throw prodError;
                idProductoMaestro = prodData.id;
            }

            const { error: varError } = await supabase.from('producto_variantes').insert([{
                producto_id: idProductoMaestro,
                nombre_variante: (item.nombre_variante || 'Única').trim(),
                precio: precioNum,
                stock_actual: parseInt(item.stock_actual, 10) || 0,
                stock_minimo: parseInt(item.stock_minimo, 10) || 0,
                codigo_barras: codBarras
            }]);
            if (varError) throw varError;
        }
        res.json({ mensaje: '¡Carga masiva procesada y agrupada correctamente!' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.delete('/api/productos/:id', async (req, res) => {
    try {
        await supabase.from('producto_variantes').delete().eq('producto_id', req.params.id);
        const { error } = await supabase.from('productos').delete().eq('id', req.params.id);
        if (error) throw error;
        res.json({ mensaje: 'Producto eliminado' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// --- PROVEEDORES Y COMPRAS ---
app.get('/api/proveedores', async (req, res) => {
    try {
        const { data, error } = await supabase.from('proveedores').select('*').order('nombre', { ascending: true });
        if (error) throw error;
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/proveedores', async (req, res) => {
    try {
        const { nombre, nit_documento, telefono, contacto } = req.body;
        if (!nombre || !nombre.trim()) return res.status(400).json({ error: 'El nombre del proveedor es obligatorio' });

        const { data, error } = await supabase
            .from('proveedores')
            .insert([{
                nombre: nombre.trim(),
                nit_documento: (nit_documento || '').trim() || null,
                telefono: (telefono || '').trim() || null,
                contacto: (contacto || '').trim() || null,
                activo: true
            }])
            .select().single();
        if (error) throw error;
        res.json({ mensaje: 'Proveedor creado con éxito', proveedor: data });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/proveedores/:id', async (req, res) => {
    try {
        const { nombre, nit_documento, telefono, contacto, activo } = req.body;
        const updatePayload = {};
        if (nombre !== undefined) updatePayload.nombre = nombre.trim();
        if (nit_documento !== undefined) updatePayload.nit_documento = (nit_documento || '').trim() || null;
        if (telefono !== undefined) updatePayload.telefono = (telefono || '').trim() || null;
        if (contacto !== undefined) updatePayload.contacto = (contacto || '').trim() || null;
        if (activo !== undefined) updatePayload.activo = !!activo;

        const { data, error } = await supabase.from('proveedores').update(updatePayload).eq('id', req.params.id).select().single();
        if (error) throw error;
        res.json({ mensaje: 'Proveedor actualizado', proveedor: data });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/compras', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('compras')
            .select(`id, proveedor_id, numero_factura, fecha_compra, fecha_actualizacion, total_compra, observaciones, proveedores ( id, nombre, nit_documento )`)
            .order('fecha_compra', { ascending: false }).limit(100);
        if (error) throw error;
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/compras/:id', async (req, res) => {
    try {
        const { data: compra, error } = await supabase
            .from('compras')
            .select(`
                id, proveedor_id, numero_factura, fecha_compra, fecha_actualizacion, total_compra, observaciones,
                proveedores ( id, nombre, nit_documento ),
                detalle_compras (
                    id, producto_variante_id, codigo_barras, cantidad, costo_unitario, subtotal,
                    producto_variantes ( id, nombre_variante, stock_actual, codigo_barras, productos ( id, nombre_producto, categoria_id ) )
                )
            `)
            .eq('id', req.params.id).single();
        if (error || !compra) return res.status(404).json({ error: 'Compra no encontrada' });
        res.json(compra);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/compras', async (req, res) => {
    try {
        const { proveedor_id, numero_factura, fecha_compra, observaciones, usuario_id, detalles } = req.body;
        if (!proveedor_id) return res.status(400).json({ error: 'Debes seleccionar un proveedor' });
        if (!Array.isArray(detalles) || detalles.length === 0) return res.status(400).json({ error: 'La compra debe incluir al menos un producto' });

        let totalCompra = 0;
        const lineasValidas = [];
        for (const item of detalles) {
            const cant = parseInt(item.cantidad, 10);
            const costo = parseFloat(item.costo_unitario) || 0;
            if (!item.producto_variante_id || isNaN(cant) || cant <= 0) {
                return res.status(400).json({ error: 'Cada ítem de compra requiere variante y cantidad mayor a 0' });
            }
            const subtotal = cant * costo;
            totalCompra += subtotal;
            lineasValidas.push({
                producto_variante_id: parseInt(item.producto_variante_id, 10),
                codigo_barras: (item.codigo_barras || '').trim() || null,
                cantidad: cant,
                costo_unitario: costo,
                subtotal
            });
        }

        const fechaMov = fecha_compra ? new Date(fecha_compra).toISOString() : new Date().toISOString();
        const { data: compraCreada, error: errCompra } = await supabase
            .from('compras')
            .insert([{
                proveedor_id: parseInt(proveedor_id, 10),
                numero_factura: (numero_factura || '').trim() || null,
                fecha_compra: fechaMov,
                total_compra: totalCompra,
                observaciones: observaciones || '',
                usuario_id: usuario_id || null
            }])
            .select().single();
        if (errCompra) throw errCompra;

        const { error: errDet } = await supabase
            .from('detalle_compras')
            .insert(lineasValidas.map(l => ({ ...l, compra_id: compraCreada.id })));
        if (errDet) throw errDet;

        for (const linea of lineasValidas) {
            const { data: variante, error: errVar } = await supabase
                .from('producto_variantes').select('stock_actual, codigo_barras').eq('id', linea.producto_variante_id).single();
            if (errVar) throw errVar;

            const updateVar = { stock_actual: (parseInt(variante.stock_actual, 10) || 0) + linea.cantidad };
            if (!variante.codigo_barras && linea.codigo_barras) updateVar.codigo_barras = linea.codigo_barras;

            await supabase.from('producto_variantes').update(updateVar).eq('id', linea.producto_variante_id);
            await supabase.from('kardex_inventario').insert([{
                variante_id: linea.producto_variante_id,
                tipo_movimiento: 'Entrada',
                cantidad: linea.cantidad,
                fecha_hora: fechaMov,
                motivo: `Compra #${compraCreada.id}${compraCreada.numero_factura ? ' (Fact. ' + compraCreada.numero_factura + ')' : ''}`,
                compra_id: compraCreada.id
            }]);
        }

        res.json({ mensaje: '¡Compra registrada e inventario actualizado!', compra: compraCreada });
    } catch (error) {
        console.error("Error al registrar compra:", error);
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/compras/:id', async (req, res) => {
    try {
        const compraId = parseInt(req.params.id, 10);
        const { proveedor_id, numero_factura, fecha_compra, observaciones, detalles } = req.body;
        if (!proveedor_id) return res.status(400).json({ error: 'Debes seleccionar un proveedor' });
        if (!Array.isArray(detalles) || detalles.length === 0) return res.status(400).json({ error: 'La compra debe incluir al menos un producto' });

        const { data: compraExistente, error: errExiste } = await supabase.from('compras').select('id').eq('id', compraId).single();
        if (errExiste || !compraExistente) return res.status(404).json({ error: 'Compra no encontrada' });

        const { data: detallesAnteriores, error: errAnt } = await supabase
            .from('detalle_compras').select('producto_variante_id, cantidad').eq('compra_id', compraId);
        if (errAnt) throw errAnt;

        const anteriorPorVariante = new Map();
        for (const d of (detallesAnteriores || [])) {
            anteriorPorVariante.set(d.producto_variante_id, (anteriorPorVariante.get(d.producto_variante_id) || 0) + (parseInt(d.cantidad, 10) || 0));
        }

        const nuevoPorVariante = new Map();
        let totalCompra = 0;
        const lineasValidas = [];
        for (const item of detalles) {
            const varId = parseInt(item.producto_variante_id, 10);
            const cant = parseInt(item.cantidad, 10);
            const costo = parseFloat(item.costo_unitario) || 0;
            if (!varId || isNaN(cant) || cant <= 0) return res.status(400).json({ error: 'Cada ítem requiere variante y cantidad mayor a 0' });

            const subtotal = cant * costo;
            totalCompra += subtotal;
            nuevoPorVariante.set(varId, (nuevoPorVariante.get(varId) || 0) + cant);
            lineasValidas.push({
                compra_id: compraId,
                producto_variante_id: varId,
                codigo_barras: (item.codigo_barras || '').trim() || null,
                cantidad: cant,
                costo_unitario: costo,
                subtotal
            });
        }

        const todasVariantes = new Set([...anteriorPorVariante.keys(), ...nuevoPorVariante.keys()]);
        for (const varId of todasVariantes) {
            const delta = (nuevoPorVariante.get(varId) || 0) - (anteriorPorVariante.get(varId) || 0);
            if (delta < 0) {
                const { data: varInfo } = await supabase
                    .from('producto_variantes').select('stock_actual, nombre_variante, productos ( nombre_producto )').eq('id', varId).single();
                const stockActual = parseInt(varInfo?.stock_actual, 10) || 0;
                if (stockActual + delta < 0) {
                    return res.status(409).json({
                        error: `No se puede reducir la compra de "${varInfo?.productos?.nombre_producto || 'Producto'} (${varInfo?.nombre_variante || ''})": stock actual (${stockActual}) menor al ajuste (${Math.abs(delta)}).`
                    });
                }
            }
        }

        const ahoraIso = new Date().toISOString();
        const updateCompraPayload = {
            proveedor_id: parseInt(proveedor_id, 10),
            numero_factura: (numero_factura || '').trim() || null,
            total_compra: totalCompra,
            observaciones: observaciones || '',
            fecha_actualizacion: ahoraIso
        };
        if (fecha_compra) updateCompraPayload.fecha_compra = new Date(fecha_compra).toISOString();

        const { data: compraActualizada, error: errUpdCompra } = await supabase
            .from('compras').update(updateCompraPayload).eq('id', compraId).select().single();
        if (errUpdCompra) throw errUpdCompra;

        const { error: errDelDet } = await supabase.from('detalle_compras').delete().eq('compra_id', compraId);
        if (errDelDet) throw errDelDet;
        const { error: errInsDet } = await supabase.from('detalle_compras').insert(lineasValidas);
        if (errInsDet) throw errInsDet;

        const factLabel = compraActualizada.numero_factura ? ` (Fact. ${compraActualizada.numero_factura})` : '';
        for (const varId of todasVariantes) {
            const delta = (nuevoPorVariante.get(varId) || 0) - (anteriorPorVariante.get(varId) || 0);
            if (delta !== 0) {
                const { data: varInfo } = await supabase.from('producto_variantes').select('stock_actual').eq('id', varId).single();
                const nuevoStock = (parseInt(varInfo?.stock_actual, 10) || 0) + delta;
                await supabase.from('producto_variantes').update({ stock_actual: nuevoStock }).eq('id', varId);
                await supabase.from('kardex_inventario').insert([{
                    variante_id: varId,
                    tipo_movimiento: delta > 0 ? 'Entrada' : 'Salida',
                    cantidad: Math.abs(delta),
                    fecha_hora: ahoraIso,
                    motivo: `Ajuste edición Compra #${compraId}${factLabel} (${delta > 0 ? '+' + delta : delta} uds)`,
                    compra_id: compraId
                }]);
            }
        }

        res.json({ mensaje: '¡Compra editada e inventario ajustado con éxito!', compra: compraActualizada });
    } catch (error) {
        console.error("Error al editar compra:", error);
        res.status(500).json({ error: error.message });
    }
});

// --- KARDEX, GASTOS, REPORTES Y FIDELIZACIÓN ---
app.post('/api/inventario/ingreso', async (req, res) => {
    try {
        const { variante_id, cantidad, motivo } = req.body;
        const { data: variante, error: errorVar } = await supabase.from('producto_variantes').select('stock_actual').eq('id', variante_id).single();
        if (errorVar) throw errorVar;

        const nuevoStock = (parseInt(variante.stock_actual, 10) || 0) + parseInt(cantidad, 10);
        await supabase.from('producto_variantes').update({ stock_actual: nuevoStock }).eq('id', variante_id);

        const { error: errorKardex } = await supabase.from('kardex_inventario').insert([{
            variante_id, tipo_movimiento: 'Entrada', cantidad: parseInt(cantidad, 10), motivo: motivo || 'Ingreso de mercancía a bodega'
        }]);
        if (errorKardex) throw errorKardex;
        res.json({ mensaje: '¡Inventario actualizado con éxito!', nuevoStock });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/kardex', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('kardex_inventario')
            .select(`id, tipo_movimiento, cantidad, fecha_hora, motivo, compra_id, producto_variantes ( nombre_variante, productos ( nombre_producto ) )`)
            .order('fecha_hora', { ascending: false }).limit(50);
        if (error) throw error;
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/gastos', async (req, res) => {
    try {
        const { data, error } = await supabase.from('gastos').select('*').order('fecha_hora', { ascending: false });
        if (error) throw error;
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/gastos', async (req, res) => {
    try {
        const { turno_id, fecha_hora, categoria_gasto, descripcion, monto, usuario_id } = req.body;
        const { data, error } = await supabase
            .from('gastos')
            .insert([{ turno_id: turno_id || null, fecha_hora: fecha_hora || new Date().toISOString(), categoria_gasto: categoria_gasto || 'Otros', descripcion: descripcion || '', monto, usuario_id: usuario_id || null }])
            .select().single();
        if (error) throw error;
        res.json({ mensaje: '¡Gasto registrado con éxito!', gasto: data });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/reportes/dashboard', async (req, res) => {
    try {
        const { inicio, fin } = req.query;
        const [{ data: categorias, error: errCat }, { data: pedidos, error: errPedidos }] = await Promise.all([
            supabase.from('categorias').select('id, nombre'),
            supabase
                .from('pedidos')
                .select(`id, fecha_hora, total, estado, detalle_pedidos ( cantidad, subtotal, producto_variantes ( nombre_variante, productos ( nombre_producto, categoria_id ) ) )`)
                .gte('fecha_hora', inicio)
                .lte('fecha_hora', fin)
                .neq('estado', 'Cancelado')
        ]);
        if (errCat) throw errCat;
        if (errPedidos) throw errPedidos;

        const mapaCategorias = {};
        (categorias || []).forEach(c => {
            mapaCategorias[c.id] = c.nombre;
        });

        let ventasTotales = 0;
        const ventasPorHora = Array(24).fill(0);
        const ventasPorDia = { 'Domingo': 0, 'Lunes': 0, 'Martes': 0, 'Miércoles': 0, 'Jueves': 0, 'Viernes': 0, 'Sábado': 0 };
        const diasSemana = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
        const rankingProductos = {};
        const ventasCategoriaMap = {};

        pedidos.forEach(p => {
            ventasTotales += parseFloat(p.total) || 0;
            const fechaCol = new Date(new Date(p.fecha_hora).getTime() - (5 * 60 * 60 * 1000));
            ventasPorHora[fechaCol.getUTCHours()] += 1;
            ventasPorDia[diasSemana[fechaCol.getUTCDay()]] += 1;

            p.detalle_pedidos.forEach(d => {
                const catId = d.producto_variantes?.productos?.categoria_id;
                const nombreCat = mapaCategorias[catId] || (catId ? `Categoría #${catId}` : 'Sin categoría');
                const subtotal = parseFloat(d.subtotal) || 0;
                const cantidad = parseInt(d.cantidad, 10) || 0;

                if (!ventasCategoriaMap[nombreCat]) {
                    ventasCategoriaMap[nombreCat] = { categoria: nombreCat, categoria_id: catId || null, ingresos: 0, unidades: 0 };
                }
                ventasCategoriaMap[nombreCat].ingresos += subtotal;
                ventasCategoriaMap[nombreCat].unidades += cantidad;

                const nombre = `${d.producto_variantes?.productos?.nombre_producto} (${d.producto_variantes?.nombre_variante})`;
                if (!rankingProductos[nombre]) rankingProductos[nombre] = { cantidad: 0, categoria: catId, ingresos: 0 };
                rankingProductos[nombre].cantidad += cantidad;
                rankingProductos[nombre].ingresos += subtotal;
            });
        });

        const rankingArray = Object.keys(rankingProductos)
            .map(k => ({ nombre: k, ...rankingProductos[k] }))
            .sort((a, b) => b.cantidad - a.cantidad);

        const ventasPorCategoria = Object.values(ventasCategoriaMap)
            .sort((a, b) => b.ingresos - a.ingresos);

        res.json({
            totalIngresos: ventasTotales,
            totalPedidos: pedidos.length,
            ventasPorHora,
            ventasPorDia,
            ventasPorCategoria,
            rankingProductos: rankingArray
        });
    } catch (error) {
        console.error("Error en Dashboard:", error);
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/clientes/todos', async (req, res) => {
    try {
        const { data, error } = await supabase.from('clientes').select('celular, nombre, fecha_nacimiento');
        if (error) throw error;
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: 'Error al consultar clientes' });
    }
});

app.get('/api/clientes/:celular', async (req, res) => {
    try {
        const { data: cliente, error } = await supabase.from('clientes').select('nombre, cantidad_stickers').eq('celular', req.params.celular).single();
        if (error || !cliente) return res.json({ existe: false, cantidad_stickers: 0, nombre: null });
        res.json({ existe: true, cantidad_stickers: cliente.cantidad_stickers, nombre: cliente.nombre });
    } catch (error) {
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

app.get('/api/clientes/:celular/premios-disponibles', async (req, res) => {
    try {
        const { data: cliente } = await supabase.from('clientes').select('cantidad_stickers').eq('celular', req.params.celular).single();
        if (!cliente) return res.json({ stickers: 0, premios: [] });

        const { data: premios } = await supabase
            .from('premios_fidelizacion')
            .select(`id, costo_stickers, variante_id_referencia, producto_variantes ( nombre_variante, productos ( nombre_producto ) )`)
            .eq('estado', true).lte('costo_stickers', cliente.cantidad_stickers).order('costo_stickers', { ascending: false });

        res.json({
            stickers: cliente.cantidad_stickers,
            premios: (premios || []).map(p => ({
                id: p.id,
                costo_stickers: p.costo_stickers,
                variante_id_referencia: p.variante_id_referencia,
                nombre_premio: `${p.producto_variantes?.productos?.nombre_producto || 'Producto'} (${p.producto_variantes?.nombre_variante || 'Variante'})`
            }))
        });
    } catch (error) {
        res.status(500).json({ error: 'Error interno' });
    }
});

app.get('/api/clientes/:celular/perfil', async (req, res) => {
    try {
        const { data: cliente } = await supabase.from('clientes').select('nombre, fecha_nacimiento, cantidad_stickers').eq('celular', req.params.celular).single();
        if (!cliente) return res.json({ existe: false });

        const { data: premios } = await supabase
            .from('premios_fidelizacion')
            .select('costo_stickers, producto_variantes(nombre_variante, productos(nombre_producto))')
            .eq('estado', true).order('costo_stickers', { ascending: true });

        res.json({
            existe: true,
            ...cliente,
            premios: (premios || []).map(p => ({
                costos: p.costo_stickers,
                nombre: `${p.producto_variantes.productos.nombre_producto} (${p.producto_variantes.nombre_variante})`
            }))
        });
    } catch (error) {
        res.status(500).json({ error: 'Error' });
    }
});

app.put('/api/clientes/:celular', async (req, res) => {
    try {
        const celular = req.params.celular;
        const { nombre, fecha_nacimiento } = req.body;
        const { data: cliente } = await supabase.from('clientes').select('nombre, cantidad_stickers').eq('celular', celular).single();

        let nuevosStickers = cliente.cantidad_stickers;
        let ganoSticker = false;
        if (!cliente.nombre && nombre && nombre.trim() !== '') {
            nuevosStickers += 1;
            ganoSticker = true;
        }

        await supabase.from('clientes').update({ nombre, fecha_nacimiento, cantidad_stickers: nuevosStickers }).eq('celular', celular);
        res.json({ success: true, ganoSticker, totalStickers: nuevosStickers });
    } catch (error) {
        res.status(500).json({ error: 'Error interno' });
    }
});

app.get('/api/admin/top-clientes', async (req, res) => {
    try {
        const [{ data: clientes, error: errCli }, { data: premios, error: errPrem }] = await Promise.all([
            supabase
                .from('clientes')
                .select('celular, nombre, cantidad_stickers')
                .order('cantidad_stickers', { ascending: false })
                .limit(20),
            supabase
                .from('premios_fidelizacion')
                .select('costo_stickers, producto_variantes ( nombre_variante, productos ( nombre_producto ) )')
                .eq('estado', true)
                .order('costo_stickers', { ascending: true })
        ]);

        if (errCli) throw errCli;
        if (errPrem) throw errPrem;

        res.json({
            clientes: clientes || [],
            premios: (premios || []).map(p => ({
                costo_stickers: p.costo_stickers,
                nombre_premio: `${p.producto_variantes?.productos?.nombre_producto || 'Premio'} (${p.producto_variantes?.nombre_variante || 'Única'})`
            }))
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/admin/premios', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('premios_fidelizacion')
            .select(`id, variante_id_referencia, costo_stickers, estado, producto_variantes ( id, nombre_variante, productos ( nombre_producto ) )`)
            .order('id', { ascending: true });
        if (error) throw error;
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/admin/premios/:id', async (req, res) => {
    try {
        const premioId = parseInt(req.params.id, 10);
        if (!premioId) return res.status(400).json({ error: 'ID de premio inválido' });

        const updatePayload = {};
        if (req.body.estado !== undefined) {
            updatePayload.estado = !!req.body.estado;
        }

        const varianteInput = req.body.variante_id !== undefined ? req.body.variante_id : req.body.variante_id_referencia;
        if (varianteInput !== undefined) {
            const varId = parseInt(varianteInput, 10);
            if (!varId) return res.status(400).json({ error: 'Variante inválida' });
            updatePayload.variante_id_referencia = varId;
        }

        if (req.body.costo_stickers !== undefined) {
            const costo = parseInt(req.body.costo_stickers, 10);
            if (!Number.isFinite(costo) || costo < 1) {
                return res.status(400).json({ error: 'El costo en stickers debe ser mayor a 0' });
            }
            updatePayload.costo_stickers = costo;
        }

        if (Object.keys(updatePayload).length === 0) {
            return res.status(400).json({ error: 'No hay campos válidos para actualizar' });
        }

        const { data, error } = await supabase
            .from('premios_fidelizacion')
            .update(updatePayload)
            .eq('id', premioId)
            .select()
            .single();
        if (error) throw error;
        res.json({ success: true, premio: data });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/admin/historial-canjes', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('historial_canjes')
            .select(`id, fecha_canje, celular_cliente, turno_id, premios_fidelizacion ( producto_variantes ( nombre_variante, productos ( nombre_producto ) ) )`)
            .order('fecha_canje', { ascending: false }).limit(100);
        if (error) throw error;
        res.json(data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/admin/premios', async (req, res) => {
    try {
        const { variante_id, costo_stickers } = req.body;
        const { error } = await supabase.from('premios_fidelizacion').insert([{ variante_id_referencia: variante_id, costo_stickers, estado: true }]);
        if (error) throw error;
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// --- FIDELIZACIÓN: CÓDIGOS DE URNA / REDES SOCIALES ---
const ALFABETO_CODIGO = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // Sin 0, O, 1, I, L

const rangoMesColombiaISO = () => {
    const ahora = new Date();
    const col = new Date(ahora.getTime() - (5 * 60 * 60 * 1000));
    const anio = col.getUTCFullYear();
    const mes = col.getUTCMonth();

    const inicioCol = new Date(Date.UTC(anio, mes, 1, 0, 0, 0, 0));
    const finCol = new Date(Date.UTC(anio, mes + 1, 1, 0, 0, 0, 0));

    return {
        inicioISO: new Date(inicioCol.getTime() + (5 * 60 * 60 * 1000)).toISOString(),
        finISO: new Date(finCol.getTime() + (5 * 60 * 60 * 1000)).toISOString()
    };
};

const generarCodigoAleatorio = (longitud = 6, prefijo = 'SEO') => {
    let cuerpo = '';
    for (let i = 0; i < longitud; i++) {
        const idx = Math.floor(Math.random() * ALFABETO_CODIGO.length);
        cuerpo += ALFABETO_CODIGO[idx];
    }
    return prefijo ? `${prefijo}-${cuerpo}` : cuerpo;
};

app.get('/api/admin/codigos-redes', async (req, res) => {
    try {
        const lote = (req.query.lote || '').trim();
        const estado = (req.query.estado || '').trim();

        let query = supabase
            .from('codigos_redes')
            .select('id, codigo, lote, puntos, estado, celular_cliente, fecha_creacion, fecha_canje')
            .order('id', { ascending: false })
            .limit(500);

        if (lote) query = query.eq('lote', lote);
        if (estado) query = query.eq('estado', estado);

        const { data, error } = await query;
        if (error) throw error;
        res.json(data || []);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/admin/codigos-redes/generar', async (req, res) => {
    try {
        const cantidad = parseInt(req.body.cantidad, 10) || 0;
        const cantidadDosPuntos = Math.max(0, parseInt(req.body.cantidad_2_puntos, 10) || 0);
        const puntosBase = Math.max(1, parseInt(req.body.puntos_base, 10) || 1);
        const lote = (req.body.lote || '').trim() || `LOTE-${new Date().toISOString().slice(0, 10)}`;
        const prefijo = (req.body.prefijo || 'SEO').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5) || 'SEO';

        if (cantidad < 1 || cantidad > 500) {
            return res.status(400).json({ error: 'La cantidad debe estar entre 1 y 500 códigos.' });
        }
        if (cantidadDosPuntos > cantidad) {
            return res.status(400).json({ error: 'La cantidad de códigos de 2 puntos no puede superar el total.' });
        }

        const { data: existentes } = await supabase.from('codigos_redes').select('codigo');
        const usados = new Set((existentes || []).map(r => r.codigo));

        const filas = [];
        let intentos = 0;
        while (filas.length < cantidad && intentos < cantidad * 20) {
            intentos++;
            const codigo = generarCodigoAleatorio(6, prefijo);
            if (usados.has(codigo)) continue;
            usados.add(codigo);

            const puntos = filas.length < cantidadDosPuntos ? 2 : puntosBase;
            filas.push({
                codigo,
                lote,
                puntos,
                estado: 'Disponible',
                fecha_creacion: new Date().toISOString()
            });
        }

        for (let i = filas.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            const tempPuntos = filas[i].puntos;
            filas[i].puntos = filas[j].puntos;
            filas[j].puntos = tempPuntos;
        }

        const { data, error } = await supabase
            .from('codigos_redes')
            .insert(filas)
            .select();
        if (error) throw error;

        res.json({ mensaje: `¡${data.length} códigos generados en el lote "${lote}"!`, codigos: data });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/admin/codigos-redes/:id/puntos', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const puntos = parseInt(req.body.puntos, 10);
        if (!id || !Number.isFinite(puntos) || puntos < 1) {
            return res.status(400).json({ error: 'Valor de puntos inválido.' });
        }

        const { data: actual, error: errActual } = await supabase
            .from('codigos_redes')
            .select('id, estado')
            .eq('id', id)
            .maybeSingle();
        if (errActual) throw errActual;
        if (!actual) return res.status(404).json({ error: 'Código no encontrado.' });
        if (actual.estado !== 'Disponible') {
            return res.status(409).json({ error: 'Solo puedes editar puntos de códigos en estado Disponible.' });
        }

        const { data, error } = await supabase
            .from('codigos_redes')
            .update({ puntos })
            .eq('id', id)
            .select()
            .single();
        if (error) throw error;

        res.json({ mensaje: 'Puntos actualizados', codigo: data });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.put('/api/admin/codigos-redes/:id/anular', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const { data: actual, error: errActual } = await supabase
            .from('codigos_redes')
            .select('id, estado')
            .eq('id', id)
            .maybeSingle();
        if (errActual) throw errActual;
        if (!actual) return res.status(404).json({ error: 'Código no encontrado.' });
        if (actual.estado === 'Canjeado') {
            return res.status(409).json({ error: 'No se puede anular un código ya canjeado.' });
        }

        const { data, error } = await supabase
            .from('codigos_redes')
            .update({ estado: 'Anulado' })
            .eq('id', id)
            .select()
            .single();
        if (error) throw error;

        res.json({ mensaje: 'Código anulado', codigo: data });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/clientes/:celular/codigos-redes-mes', async (req, res) => {
    try {
        const celular = (req.params.celular || '').trim();
        const { inicioISO, finISO } = rangoMesColombiaISO();

        const { data, error } = await supabase
            .from('codigos_redes')
            .select('id, codigo, puntos, fecha_canje')
            .eq('celular_cliente', celular)
            .eq('estado', 'Canjeado')
            .gte('fecha_canje', inicioISO)
            .lt('fecha_canje', finISO);
        if (error) throw error;

        const usadosMes = (data || []).length;
        res.json({ usadosMes, limiteMensual: 2, restantesMes: Math.max(0, 2 - usadosMes) });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/fidelizacion/canjear-codigo', async (req, res) => {
    try {
        const celular = (req.body.celular || '').trim();
        const codigoIngresado = (req.body.codigo || '').trim().toUpperCase();

        if (!celular || !codigoIngresado) {
            return res.status(400).json({ error: 'Debes indicar tu celular y el código del papelito.' });
        }

        const { data: cliente, error: errCli } = await supabase
            .from('clientes')
            .select('celular, nombre, cantidad_stickers')
            .eq('celular', celular)
            .maybeSingle();
        if (errCli) throw errCli;
        if (!cliente) {
            return res.status(404).json({
                error: 'Este número no está inscrito en Seori Rewards. Pregunta en caja para inscribirte con tu compra.'
            });
        }

        const { inicioISO, finISO } = rangoMesColombiaISO();
        const { data: canjesMes, error: errMes } = await supabase
            .from('codigos_redes')
            .select('id')
            .eq('celular_cliente', celular)
            .eq('estado', 'Canjeado')
            .gte('fecha_canje', inicioISO)
            .lt('fecha_canje', finISO);
        if (errMes) throw errMes;

        const usadosMes = (canjesMes || []).length;
        if (usadosMes >= 2) {
            return res.status(409).json({
                error: 'Ya alcanzaste el límite de 2 códigos por redes sociales este mes.'
            });
        }

        const { data: codRow, error: errCod } = await supabase
            .from('codigos_redes')
            .select('id, codigo, puntos, estado')
            .eq('codigo', codigoIngresado)
            .maybeSingle();
        if (errCod) throw errCod;
        if (!codRow) {
            return res.status(404).json({ error: 'El código ingresado no existe.' });
        }
        if (codRow.estado !== 'Disponible') {
            return res.status(409).json({ error: `Este código ya fue ${codRow.estado.toLowerCase()}.` });
        }

        const fechaCanje = new Date().toISOString();

        const { data: codCanjeado, error: errUpdCod } = await supabase
            .from('codigos_redes')
            .update({
                estado: 'Canjeado',
                celular_cliente: celular,
                fecha_canje: fechaCanje
            })
            .eq('id', codRow.id)
            .eq('estado', 'Disponible')
            .select()
            .single();
        if (errUpdCod || !codCanjeado) {
            return res.status(409).json({ error: 'Este código acaba de ser utilizado.' });
        }

        const puntosGanados = parseInt(codCanjeado.puntos, 10) || 1;
        const nuevoSaldo = (parseInt(cliente.cantidad_stickers, 10) || 0) + puntosGanados;

        const { error: errUpdCli } = await supabase
            .from('clientes')
            .update({ cantidad_stickers: nuevoSaldo })
            .eq('celular', celular);
        if (errUpdCli) throw errUpdCli;

        res.json({
            success: true,
            mensaje: `¡Felicidades! Ganaste ${puntosGanados} punto(s) por tu publicación.`,
            puntosGanados,
            totalStickers: nuevoSaldo,
            usadosMes: usadosMes + 1,
            restantesMes: Math.max(0, 2 - (usadosMes + 1))
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
    console.log(`🚀 Servidor y Tiempo Real corriendo a máxima velocidad en el puerto ${PORT}`);
});
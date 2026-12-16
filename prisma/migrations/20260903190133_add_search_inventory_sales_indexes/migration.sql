-- Indices para GET /api/buscar.
--
-- Perfilado sobre la demo (15.000 productos, 225.000 inventarios, 180.620
-- ventas) mostro dos barridos completos de tabla en CADA peticion del buscador:
--
--   · Inventario: Seq Scan de 225.000 filas para devolver los 750 stocks de la
--     pagina. El unico indice empieza por "sucursalId", asi que un filtro por
--     "productoId" solo no puede aprovecharlo.
--
--   · Venta: el planificador usaba el indice de "createdAt", traia las 70.580
--     ventas de los ultimos 30 dias y descartaba el 99,8 % por producto.
--
-- Ninguno cambia datos ni resultados: solo planes de ejecucion.

-- CreateIndex
CREATE INDEX "Inventario_productoId_idx" ON "Inventario"("productoId");

-- CreateIndex
--
-- El orden de la clave es deliberado: (productoId, createdAt), NO
-- (productoId, sucursalId, createdAt). "sucursalId" es clave de AGRUPACION, no
-- predicado de filtro; ponerlo en medio separaria "productoId" del rango de
-- "createdAt" y el indice dejaria de resolver el rango en un solo recorrido.
--
-- "sucursalId" y "cantidad" van como columnas INCLUDE: no forman parte de la
-- clave, pero viajan en la hoja del indice y permiten que la consulta se
-- resuelva sin visitar la tabla (Index Only Scan). Prisma no sabe declarar
-- INCLUDE, de ahi que este indice se escriba a mano aqui; en schema.prisma
-- figura como @@index([productoId, createdAt]) y ambos describen la misma
-- clave, que es lo que Prisma compara al detectar deriva.
CREATE INDEX "Venta_productoId_createdAt_idx"
  ON "Venta"("productoId", "createdAt")
  INCLUDE ("sucursalId", "cantidad");

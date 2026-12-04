-- Elimina la encuesta opcional «Calibra tu Hub» (miforms) — 2026-12-04, pedido del dueño.
--
-- La mini-app /miforms/, el popup «Gana 25 créditos gratis» y el afordance
-- del sidebar se borraron del frontend. Sin ellos, el RPC que daba el bono ya
-- no tiene quién lo llame: se elimina para no dejar un punto de cobro huérfano.
--
-- No se tocan los datos: las filas `credit_transactions` con
-- reason = 'miforms_bonus' (y su índice único) quedan como historia, y la
-- columna `intel_hub_intake.hub_unlocked` se conserva (solo se lee de forma
-- histórica; borrarla no aporta nada y podría romper algo que la lea).

DROP FUNCTION IF EXISTS public.claim_miforms_bonus_credits();

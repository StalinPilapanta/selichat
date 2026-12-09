"use client";
/**
 * Tipo de tienda (dropshipping / inventario propio) de la tienda activa, compartido por el
 * switch del encabezado, Configuración, el catálogo y los pedidos: si se cambia en un lugar,
 * los demás se enteran sin recargar.
 */
import {
  DEFAULT_LOCAL_DELIVERY,
  EMPTY_LOCATION,
  type InventoryMode,
  type LocalDeliveryConfig,
  type StoreLocation,
} from "@chatea/shared";
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { api } from "@/lib/api";
import { useActiveOrganization, useSession } from "@/lib/auth-client";

export type StoreSettings = {
  inventoryMode: InventoryMode;
  location: StoreLocation;
  delivery: LocalDeliveryConfig;
  currency: string;
  locationReady: boolean;
};

const DEFAULT: StoreSettings = {
  inventoryMode: "dropshipping",
  location: EMPTY_LOCATION,
  delivery: DEFAULT_LOCAL_DELIVERY,
  currency: "USD",
  locationReady: false,
};

type Ctx = StoreSettings & {
  loaded: boolean;
  /** Inventario propio activo. */
  own: boolean;
  reload: () => Promise<void>;
  /** Guarda el modo, la ficha del local y las entregas (lanza el error del API). */
  save: (next: Pick<StoreSettings, "inventoryMode" | "location" | "delivery">) => Promise<void>;
};

const StoreModeContext = createContext<Ctx>({
  ...DEFAULT,
  loaded: false,
  own: false,
  reload: async () => {},
  save: async () => {},
});
export const useStoreMode = () => useContext(StoreModeContext);

/** ¿El usuario puede cambiar el tipo de tienda? (dueño o administrador) */
export function useCanManageStore() {
  const { data: session } = useSession();
  const { data: active } = useActiveOrganization();
  const role = active?.members?.find((m) => m.userId === session?.user.id)?.role ?? "";
  return role.split(",").some((r) => r === "owner" || r === "admin");
}

export function StoreModeProvider({
  tenantId,
  children,
}: {
  tenantId: string;
  children: React.ReactNode;
}) {
  const [s, setS] = useState<StoreSettings>(DEFAULT);
  const [loaded, setLoaded] = useState(false);

  const reload = useCallback(async () => {
    try {
      setS(await api<StoreSettings>("/api/settings/store"));
    } catch {
      // Sin red: queda dropshipping, que es el flujo de siempre.
    } finally {
      setLoaded(true);
    }
  }, []);

  const save = useCallback<Ctx["save"]>(async (next) => {
    setS(await api<StoreSettings>("/api/settings/store", { method: "PUT", body: next }));
  }, []);

  useEffect(() => {
    void tenantId;
    setLoaded(false);
    reload();
  }, [tenantId, reload]);

  return (
    <StoreModeContext.Provider
      value={{ ...s, loaded, own: s.inventoryMode === "propio", reload, save }}
    >
      {children}
    </StoreModeContext.Provider>
  );
}

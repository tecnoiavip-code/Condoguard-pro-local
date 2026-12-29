export interface Resident {
  id: string;
  name: string;
  cpf?: string;
  apartment: string;
  phone?: string;
  email?: string;
  photo?: string;
  /** Marca explícita de que o usuário removeu a foto (evita apagar foto por engano). */
  photoRemoved?: boolean;
  vehiclePlate?: string;
  vehicleModel?: string;
  vehicleColor?: string;
  vehicleTag?: string;
  contractType?: string;
  contractEndDate?: string;
  personType?: 'morador' | 'empregado' | 'prestador';
  createdAt: string;
}

export interface Mail {
  id: string;
  residentId: string;
  sender: string;
  packageType: 'Carta' | 'Pacote Pequeno' | 'Pacote Médio' | 'Pacote Grande';
  notes: string;
  trackingCode?: string;
  photoUrl?: string;
  receivedAt: string;
  status: 'pending' | 'delivered';
  deliveredAt: string | null;
  withdrawnBy: string | null;
}

export interface AccessEntry {
  id: string;
  visitorName: string;
  visitorDocument: string;
  visitorType: 'visitor' | 'service_provider' | 'delivery';
  residentId: string;
  residentName: string;
  apartment: string;
  purpose: string;
  entryTime: string;
  exitTime: string | null;
  vehiclePlate?: string;
  vehicleModel?: string;
  vehicleColor?: string;
  photo?: string;
  company?: string;
  autoRecognized?: boolean;
  badgeNumber?: string;
}

export interface DeviceGateConfig {
  relay_url?: string;
  relay_method?: 'GET' | 'POST' | string;
  relay_token?: string;
  relay_channel?: string;
  /** Control iD: 'sec_box' (padrão iDFace) ou 'door'. */
  relay_action?: 'sec_box' | 'door' | string;
  sec_box_id?: string;
  door_id?: number | string;
}

export interface Device {
  id: string;
  name: string;
  type: 'facial_recognition' | 'vehicle_tag' | 'card_reader' | 'license_plate' | 'biometric';
  location: string;
  status: 'online' | 'offline';
  lastSync: string;
  ipAddress?: string;
  serialNumber?: string;
  /** Ligado/desligado do dispositivo. Desativado = não aciona relé (tag nem facial). */
  isActive?: boolean;
  /** Protocolo de integração. Ausente em registros antigos = Control iD PUSH. */
  protocol?: 'controlid_push' | 'generic_webhook' | string;
  brand?: string;
  /** Token individual do dispositivo para o webhook (gerado pelo servidor). */
  webhookToken?: string;
  /** Configuração de abertura: relé HTTP (qualquer marca) e ação Control iD. */
  gateConfig?: DeviceGateConfig;
  capabilities?: string[] | string;
}

export interface RealtimeEvent {
  id: string;
  type: 'entry' | 'exit' | 'mail' | 'alert' | 'device';
  description: string;
  timestamp: string;
  priority: 'low' | 'medium' | 'high';
  relatedId?: string;
}

export interface DashboardStats {
  totalResidents: number;
  pendingMails: number;
  activeVisitors: number;
  todayEntries: number;
}

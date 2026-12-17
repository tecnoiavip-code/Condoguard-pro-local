import { DoorOpen, MapPin } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import {
  CONDOMINIUM_MAP_IMAGE,
  CONDOMINIUM_STREETS,
  GATE_PIN,
  getStreetFromApartment,
} from '@/lib/condominium-map';

interface CondominiumMapDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  apartment?: string | null;
  residentName?: string | null;
}

const CondominiumMapDialog = ({ open, onOpenChange, apartment, residentName }: CondominiumMapDialogProps) => {
  const street = getStreetFromApartment(apartment);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[92vh] overflow-y-auto p-0">
        <DialogHeader className="px-5 pt-5 pb-1 sm:px-6 sm:pt-6">
          <DialogTitle className="flex items-center gap-2">
            <MapPin className="h-5 w-5 text-primary" />
            Mapa do condomínio
          </DialogTitle>
          <DialogDescription>
            Localize a alameda do morador visitado. A portaria fica no início da Alameda Principal.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-4 px-5 pb-5 sm:grid-cols-[minmax(0,380px)_210px] sm:px-6 sm:pb-6">
          <div className="relative overflow-hidden rounded-xl border bg-muted shadow-sm">
            <img
              src={CONDOMINIUM_MAP_IMAGE}
              alt="Mapa do condomínio com a portaria e as alamedas Carmel, Salinas, Long Beach, Sausalito e San Francisco"
              className="block h-auto w-full select-none"
              draggable={false}
            />

            {/* Portaria */}
            <div
              className="absolute z-10 flex -translate-y-1/2 items-center gap-1 rounded-full bg-emerald-600 px-2 py-0.5 text-[10px] font-semibold text-white shadow-md"
              style={{ left: `${GATE_PIN.x}%`, top: `${GATE_PIN.y}%`, marginLeft: '1rem' }}
            >
              <DoorOpen className="h-3 w-3" />
              Portaria
            </div>

            {/* Alfinete da rua selecionada */}
            {street && (
              <div
                className="absolute z-20 -translate-x-1/2 -translate-y-full"
                style={{ left: `${street.pin.x}%`, top: `${street.pin.y}%` }}
              >
                <span className="absolute bottom-1 left-1/2 h-7 w-7 -translate-x-1/2 translate-y-1/2 animate-ping rounded-full bg-red-500/30" />
                <MapPin
                  className="relative h-9 w-9 text-red-600 drop-shadow-lg"
                  fill="currentColor"
                  stroke="white"
                  strokeWidth={1.4}
                />
                <span className="absolute left-full top-1/2 ml-1 -translate-y-1/2 whitespace-nowrap rounded-full border bg-background/95 px-2 py-0.5 text-[11px] font-semibold shadow-sm">
                  {street.label}
                </span>
              </div>
            )}
          </div>

          <div className="space-y-3">
            <div className="rounded-lg border bg-card p-3">
              <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Morador visitado</p>
              <p className="mt-1 text-sm font-semibold leading-tight">
                {residentName || 'Nenhum morador selecionado'}
              </p>
              <p className="text-xs text-muted-foreground">{apartment || 'Selecione o morador no formulário'}</p>

              <div className="mt-3 flex items-start gap-1.5 border-t pt-2.5">
                <MapPin className={cn('mt-0.5 h-4 w-4 shrink-0', street ? 'text-red-600' : 'text-muted-foreground')} />
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Rua</p>
                  <p className="text-sm font-semibold leading-tight">
                    {street?.label || 'Não identificada no mapa'}
                  </p>
                </div>
              </div>
            </div>

            <div className="space-y-1.5">
              <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Alamedas laterais</p>
              {CONDOMINIUM_STREETS.map((item) => (
                <div
                  key={item.id}
                  className={cn(
                    'flex items-center gap-2 rounded-md border px-2 py-1 text-xs transition-colors',
                    street?.id === item.id
                      ? 'border-primary/40 bg-primary/10 font-semibold text-primary'
                      : 'border-transparent text-muted-foreground',
                  )}
                >
                  <span
                    className={cn(
                      'h-1.5 w-1.5 shrink-0 rounded-full',
                      street?.id === item.id ? 'bg-primary' : 'bg-muted-foreground/40',
                    )}
                  />
                  {item.label}
                </div>
              ))}
            </div>

            <p className="text-[11px] leading-relaxed text-muted-foreground">
              Da portaria, siga pela Alameda Principal. As alamedas laterais aparecem nesta ordem:
              Carmel, Salinas, Long Beach, Sausalito e San Francisco.
            </p>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};

export default CondominiumMapDialog;

import { cn } from '@/lib/utils';
import { LayoutDashboard, Users, FileText, Mail, ScrollText, Settings, ClipboardList, MessageSquare, Shield, MailSearch, Megaphone, Sparkles, ArrowRight, Phone } from 'lucide-react';

interface SidebarProps {
  activeSection: string;
  onSectionChange: (section: string) => void;
  isOpen: boolean;
}

const navItems = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard, group: 'Principal' },
  { id: 'residents', label: 'Moradores', icon: Users, group: 'Cadastros' },
  { id: 'new-registry', label: 'Novo Cadastro', icon: FileText, group: 'Cadastros' },
  { id: 'mail', label: 'Correspondências', icon: Mail, group: 'Cadastros' },
  { id: 'mail-logs', label: 'Log Correspondências', icon: MailSearch, group: 'Cadastros' },
  
  { id: 'staff-chat', label: 'Chat Moradores', icon: MessageSquare, group: 'Comunicação' },
  { id: 'authorizations', label: 'Autorizações', icon: Shield, group: 'Comunicação' },
  { id: 'announcements', label: 'Comunicados', icon: Megaphone, group: 'Comunicação' },
  { id: 'reports', label: 'Plantão & Ocorrências', icon: ClipboardList, group: 'Operações' },
  { id: 'logs', label: 'Logs de Acesso', icon: ScrollText, group: 'Sistema' },
  { id: 'settings', label: 'Configurações', icon: Settings, group: 'Sistema' },
];

const groups = ['Principal', 'Cadastros', 'Comunicação', 'Operações', 'Sistema'];

export const Sidebar = ({ activeSection, onSectionChange, isOpen }: SidebarProps) => {

  return (
    <aside
      className={cn(
        'fixed top-[88px] z-20 h-[calc(100vh-88px)] w-80 shrink-0 bg-card shadow-card transition-transform duration-300 overflow-hidden flex flex-col md:relative md:top-0 md:h-full',
        'md:translate-x-0',
        isOpen ? 'translate-x-0' : '-translate-x-full'
      )}
    >
      <div className="flex-1 overflow-y-auto overscroll-contain p-6 space-y-6">
        {groups.map((group) => (
          <div key={group}>
            <h3 className="text-xs font-bold text-muted-foreground uppercase tracking-wider mb-3">
              {group}
            </h3>
            <nav className="space-y-2">
              {navItems
                .filter((item) => item.group === group)
                .map((item) => {
                  const Icon = item.icon;
                  const isActive = activeSection === item.id;
                  
                  return (
                    <button
                      key={item.id}
                      onClick={() => onSectionChange(item.id)}
                      className={cn(
                        'w-full flex items-center space-x-3 px-4 py-3 rounded-xl text-left font-medium transition-all',
                        'hover:translate-x-2',
                        isActive
                          ? 'bg-primary text-primary-foreground shadow-elegant translate-x-1'
                          : 'text-foreground hover:bg-muted'
                      )}
                    >
                      <Icon className="h-5 w-5" />
                      <span className="flex-1">{item.label}</span>
                    </button>
                  );
                })}
            </nav>
          </div>
        ))}

        <div className="mt-2 border-t border-border/60 pt-4 space-y-3 text-xs text-muted-foreground">
          <a
            href="/apresentacao"
            className="group flex items-center gap-2 rounded-lg px-2 py-1.5 font-medium transition-colors hover:bg-primary/10 hover:text-primary"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span className="flex-1">Conheça o PortalGuard</span>
            <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
          </a>
          <div className="space-y-1.5 px-2">
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
              <span className="font-medium text-foreground">© {new Date().getFullYear()} PortalGuard</span>
              <span className="text-muted-foreground/50">•</span>
              <span>Todos os direitos reservados</span>
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <a href="#" className="transition-colors hover:text-primary">Política de Privacidade</a>
              <span className="text-muted-foreground/50">•</span>
              <a href="#" className="transition-colors hover:text-primary">Termos de Uso</a>
            </div>
            <div className="pt-2 space-y-1">
              <p className="font-medium text-foreground/80">Suporte</p>
              <a href="mailto:tecno.iavip@gmail.com" className="flex items-center gap-1.5 transition-colors hover:text-primary">
                <Mail className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">tecno.iavip@gmail.com</span>
              </a>
              <a href="tel:+5511976949949" className="flex items-center gap-1.5 transition-colors hover:text-primary">
                <Phone className="h-3.5 w-3.5 shrink-0" />
                <span>(11) 97694-9949</span>
              </a>
            </div>
          </div>
        </div>
      </div>
    </aside>
  );
};

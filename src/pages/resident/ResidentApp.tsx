import { useState } from 'react';
import ResidentLayout, { type Counts } from './ResidentLayout';
import ResidentDashboard from './ResidentDashboard';
import ResidentMails from './ResidentMails';
import ResidentVisitors from './ResidentVisitors';

const ResidentApp = () => {
  const [activeTab, setActiveTab] = useState('home');
  const [counts, setCounts] = useState<Counts>({ notif: 0, mails: 0 });

  const handleTabChange = (tab: string) => {
    setActiveTab(tab);
  };

  const renderTab = () => {
    switch (activeTab) {
      case 'home': return <ResidentDashboard onNavigate={handleTabChange} counts={counts} />;
      case 'mails': return <ResidentMails />;
      case 'visitors': return <ResidentVisitors />;
      default: return <ResidentDashboard onNavigate={handleTabChange} counts={counts} />;
    }
  };

  return (
    <ResidentLayout activeTab={activeTab} onTabChange={handleTabChange} counts={counts} setCounts={setCounts}>
      {renderTab()}
    </ResidentLayout>
  );
};

export default ResidentApp;

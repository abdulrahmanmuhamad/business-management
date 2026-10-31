import {expect,it} from 'vitest';
import {dashboardPeriodDates} from '../../packages/database/src/reporting';
import {monthDates} from '../../apps/web/app/owner-overview';
it('keeps complete prior calendar months and current-month truncation across month and leap boundaries',()=>{
 expect(monthDates('2026-09','2026-10-01')).toHaveLength(30);
 expect(monthDates('2026-10','2026-11-01')).toHaveLength(31);
 expect(monthDates('2024-02','2024-03-01')).toHaveLength(29);
 expect(monthDates('2026-02','2026-03-01')).toHaveLength(28);
 expect(monthDates('2026-11','2026-11-05')).toEqual(['2026-11-01','2026-11-02','2026-11-03','2026-11-04','2026-11-05']);
});
it('validates closed calendar labels and bounds period work before database access',()=>{
 for(const [a,b] of [['2026-02-29','2026-03-01'],['0000-01-01','0000-01-02'],['2026-01-02','2026-01-01'],['2026-01-01','2026-02-01'],['2026-1-01','2026-01-02'],['2026-01-01T00:00:00Z','2026-01-02']])expect(()=>dashboardPeriodDates(a??'',b??'')).toThrow(RangeError);
 expect(dashboardPeriodDates('2026-03-07','2026-03-09')).toEqual(['2026-03-07','2026-03-08','2026-03-09']);
 expect(dashboardPeriodDates('2026-10-31','2026-11-02')).toEqual(['2026-10-31','2026-11-01','2026-11-02']);
 expect(dashboardPeriodDates('2024-02-28','2024-03-01')).toEqual(['2024-02-28','2024-02-29','2024-03-01']);
 expect(dashboardPeriodDates('2026-01-01','2026-01-31')).toHaveLength(31);
 expect(dashboardPeriodDates('9999-12-31','9999-12-31')).toEqual(['9999-12-31']);
});

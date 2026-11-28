import { useMemo, useState } from 'react';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useAppState } from '@/store/AppContext';

import { calculate } from '@/lib/calculator';

export default function CalculatorPage() {
  const { state, updateUiState } = useAppState();
  const expression = state.uiState.calculatorExpression;
  const [searchMin, setSearchMin] = useState('-1000');
  const [searchMax, setSearchMax] = useState('1000');

  const result = useMemo(() => calculate(expression, { min: Number(searchMin), max: Number(searchMax) }), [expression, searchMin, searchMax]);

  return (
    <DashboardLayout pageTitle="计算器">
      <div className="max-w-5xl mx-auto space-y-4">
        <Tabs value="arithmetic" className="space-y-4">
          <TabsList className="bg-secondary">
            <TabsTrigger value="arithmetic">算数计算机</TabsTrigger>
          </TabsList>

          <TabsContent value="arithmetic">
            <Card className="p-5 bg-card border-border space-y-4">
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-foreground">表达式 / 一元方程</h3>
                <p className="text-xs text-muted-foreground">
                  支持 + - * / % ^ ( )、常量 pi/e、函数 log/ln/lg/sqrt/abs。输入方程时使用 x 和等号，例如：x^2-5x+6=0
                </p>
                <p className="text-xs text-muted-foreground">
                  实多项式支持最高64次并识别重根；其他方程采用区间近似搜索，可能遗漏部分解。
                </p>
              </div>

              <Input
                value={expression}
                onChange={event =>
                  updateUiState({
                    calculatorExpression: event.target.value,
                  })
                }
                placeholder="请输入，如：2*(3+4)^2 或 x^2-5x+6=0"
                className="h-10 text-base"
              />
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>通用方程近似搜索范围</span>
                <Input aria-label="近似搜索下界" type="number" value={searchMin} onChange={event => setSearchMin(event.target.value)} className="h-8 w-32" />
                <span>至</span>
                <Input aria-label="近似搜索上界" type="number" value={searchMax} onChange={event => setSearchMax(event.target.value)} className="h-8 w-32" />
              </div>

              <div className="rounded-lg border border-border/70 bg-secondary/20 p-4">
                <p className="text-xs text-muted-foreground mb-1">当前结果</p>
                <p
                  className={`text-lg font-semibold break-all ${
                    result.kind === 'error'
                      ? 'text-destructive'
                      : result.kind === 'warn'
                        ? 'text-amber-400'
                        : result.kind === 'ok'
                          ? 'text-foreground'
                          : 'text-muted-foreground'
                  }`}
                >
                  {result.message}
                </p>
              </div>
            </Card>
          </TabsContent>
        </Tabs>
      </div>
    </DashboardLayout>
  );
}

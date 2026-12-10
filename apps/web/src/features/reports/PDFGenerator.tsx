import { getRestaurantReport } from '@/lib/api';
import { SensorLocation } from '@zc8/types';
import { useRef, useState } from 'react';
import { DatePicker } from './DatePicker';
import { t } from "@/i18n";

async function openPdfInNewTab(device_id: string, date : Date | undefined){
  try {
    const file = await getRestaurantReport(device_id, date);
    if(file == undefined){
      return;
    }
    const fileURL = URL.createObjectURL(file);

    window.open(fileURL, '_blank');

  } catch (error) {
    console.error("Error opening PDF:", error);
  }
};

function PDFGenerator({sensor} : {sensor : SensorLocation}) {
  const pdfRef = useRef(null);
  const [date, setDate] = useState<Date | undefined>(() => new Date());

  return (
    <div className='border-2 mt-2 p-2'>
      <div ref={pdfRef}>
        <h1>{t("safety.report")} - {sensor.name}</h1>
      </div>
      <DatePicker date={date} setDate={setDate}/>
      <button
        onClick={()=>openPdfInNewTab(sensor.id, date)}
        className='border m-2 rounded-md p-2'
      >
        {t("reports.downloadPdf")}
      </button>
    </div>
  );
};

export default PDFGenerator;
